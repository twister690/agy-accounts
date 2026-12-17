import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const WININET_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const CACHE_TTL_MS = 15_000;

let cachedProxy = { at: 0, url: '' };

function normalizeProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let val = raw.trim();
  if (!val) return '';
  // Handle Windows per-protocol syntax: "http=127.0.0.1:7890;https=127.0.0.1:7890"
  if (val.includes('=')) {
    const parts = val.split(';').map((s) => s.trim()).filter(Boolean);
    const httpsEntry = parts.find((p) => p.toLowerCase().startsWith('https='));
    const httpEntry = parts.find((p) => p.toLowerCase().startsWith('http='));
    const chosen = httpsEntry || httpEntry || parts[0];
    if (chosen) {
      const idx = chosen.indexOf('=');
      val = idx >= 0 ? chosen.slice(idx + 1).trim() : chosen;
    }
  }
  if (!val) return '';
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(val)) {
    val = `http://${val}`;
  }
  try {
    const parsed = new URL(val);
    return parsed.origin;
  } catch {
    return '';
  }
}

function queryWinInetProxy() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve('');
      return;
    }
    execFile(
      'reg.exe',
      ['query', WININET_REG_KEY],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve('');
          return;
        }
        const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
        const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
        if (!enabled) {
          resolve('');
          return;
        }
        const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
        const rawServer = serverMatch ? serverMatch[1].trim() : '';
        resolve(normalizeProxyUrl(rawServer));
      },
    );
  });
}

export async function detectSystemProxy({ force = false } = {}) {
  const envProxy = normalizeProxyUrl(
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    '',
  );
  if (envProxy) return envProxy;

  const now = Date.now();
  if (!force && now - cachedProxy.at < CACHE_TTL_MS) {
    return cachedProxy.url;
  }
  const detected = await queryWinInetProxy();
  cachedProxy = { at: now, url: detected };
  return detected;
}

export async function resolveProxyUrl(settings = {}) {
  const mode = settings?.proxyMode || 'auto';
  if (mode === 'direct') return '';
  if (mode === 'custom') return normalizeProxyUrl(settings?.customProxy || '');
  return detectSystemProxy();
}

function connectTunnel(proxyUrl, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        Host: `${targetHost}:${targetPort}`,
      },
      timeout: timeoutMs,
    });

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      connectReq.destroy();
      reject(err);
    };

    connectReq.on('connect', (res, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
        return;
      }
      settled = true;
      resolve(socket);
    });

    connectReq.on('timeout', () => fail(new Error('Proxy CONNECT timed out')));
    connectReq.on('error', fail);
    connectReq.end();
  });
}

export async function httpRequest(urlStr, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = undefined,
    proxyUrl = '',
    timeoutMs = 15_000,
    binary = false,
    maxRedirects = 0,
  } = options;

  const target = new URL(urlStr);
  const isHttps = target.protocol === 'https:';
  const targetPort = Number(target.port) || (isHttps ? 443 : 80);
  const reqHeaders = { ...headers };
  const payload = body === undefined || body === null
    ? null
    : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));

  if (payload !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = Buffer.byteLength(payload);
  }

  let tunnelSocket = null;
  if (proxyUrl && isHttps) {
    tunnelSocket = await connectTunnel(proxyUrl, target.hostname, targetPort, timeoutMs);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishError = (err) => {
      if (settled) return;
      settled = true;
      if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy();
      reject(err);
    };

    const reqOptions = {
      hostname: target.hostname,
      port: targetPort,
      path: target.pathname + target.search,
      method,
      headers: reqHeaders,
      timeout: timeoutMs,
    };

    if (tunnelSocket) {
      reqOptions.createConnection = () => tls.connect({
        socket: tunnelSocket,
        servername: target.hostname,
      });
    } else if (proxyUrl && !isHttps) {
      const proxy = new URL(proxyUrl);
      reqOptions.hostname = proxy.hostname;
      reqOptions.port = Number(proxy.port) || 80;
      reqOptions.path = urlStr;
    }

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const buf = Buffer.concat(chunks);
        const status = res.statusCode || 0;
        const loc = res.headers?.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc && maxRedirects > 0) {
          const nextUrl = new URL(loc, urlStr).href;
          const nextHeaders = { ...headers };
          for (const k of Object.keys(nextHeaders)) {
            if (k.toLowerCase() === 'host' || k.toLowerCase() === 'content-length') {
              delete nextHeaders[k];
            }
          }
          httpRequest(nextUrl, {
            ...options,
            headers: nextHeaders,
            method: status === 303 ? 'GET' : method,
            body: status === 303 ? undefined : body,
            maxRedirects: maxRedirects - 1,
          }).then(resolve, reject);
          return;
        }
        if (binary) {
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers,
            buffer: buf,
            text: '',
            json: null,
          });
          return;
        }
        const text = buf.toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({
          status,
          ok: status >= 200 && status < 300,
          headers: res.headers,
          text,
          json,
        });
      });
      res.on('error', finishError);
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', finishError);

    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}
