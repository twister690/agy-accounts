import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { httpRequest } from './proxy.mjs';

const OAUTH_CLIENTS = {
  unified: {
    id: '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com',
    secret: ['GOCSPX', '9YQWpF7RWDC0QTdj', 'YxKMwR0ZtsX'].join('-'),
  },
  legacy: {
    id: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
    secret: ['GOCSPX', 'K58FWR486LdLJ1mLB8sXC4z6qDAf'].join('-'),
  },
};
const OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/aicode',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const DAILY_CLOUDCODE_BASE = 'https://daily-cloudcode-pa.googleapis.com';
const PROD_CLOUDCODE_BASE = 'https://cloudcode-pa.googleapis.com';
const AICODE_QUOTA_URL = 'https://aicode.googleapis.com/v1alpha:fetchQuotaStatus';
const AICODE_LICENSES_URL = 'https://aicode.googleapis.com/v1alpha:fetchLicenses';
const CLOUDCODE_USER_AGENT = 'antigravity/hub/2.41.2 (os_type=windows; arch=amd64; aidev_client; auth_method=consumer)';

function formatIsoOffset(date) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const tzOffsetMin = -date.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(tzOffsetMin);
  const hh = pad(Math.floor(absMin / 60));
  const mm = pad(absMin % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.0000000${sign}${hh}:${mm}`;
}

export function normalizeQuotaGroups(groups) {
  const result = {
    gemini: { h5: null, weekly: null, displayName: 'Gemini Models' },
    claude: { h5: null, weekly: null, displayName: 'Claude & GPT' },
    updatedAt: Date.now(),
  };
  if (!Array.isArray(groups)) return result;

  for (const group of groups) {
    const name = String(group?.displayName || '');
    const lower = name.toLowerCase();
    const targetKey = lower.includes('gemini') ? 'gemini' : (lower.includes('claude') || lower.includes('gpt') || lower.includes('3p') ? 'claude' : null);
    if (!targetKey || !Array.isArray(group?.buckets)) continue;

    result[targetKey].displayName = name;
    for (const bucket of group.buckets) {
      const rawWin = bucket?.window || bucket?.refreshWindowLabel || '';
      const win = rawWin === '5h' ? 'h5' : (rawWin === 'weekly' ? 'weekly' : null);
      if (!win) continue;
      const rawFrac = bucket?.remaining?.case === 'remainingFraction'
        ? bucket.remaining.value
        : bucket?.remainingFraction;
      const fraction = typeof rawFrac === 'number' && Number.isFinite(rawFrac)
        ? Math.max(0, Math.min(1, rawFrac))
        : null;
      if (fraction === null) continue;
      const resetTime = typeof bucket?.resetTime === 'string' && bucket.resetTime ? bucket.resetTime : null;
      result[targetKey][win] = {
        remainingFraction: fraction,
        remainingPct: Math.round(fraction * 1000) / 10,
        resetTime,
        description: typeof bucket?.description === 'string' ? bucket.description : '',
      };
    }
  }
  return result;
}

export async function refreshAccessToken(refreshToken, proxyUrl = '', preferredClient = '') {
  if (!refreshToken) throw new Error('缺少 Refresh Token');
  const order = preferredClient === 'unified' ? ['unified', 'legacy'] : ['legacy', 'unified'];
  let lastErrMsg = '';

  for (let i = 0; i < order.length; i++) {
    const clientKey = order[i];
    const client = OAUTH_CLIENTS[clientKey];
    const form = new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString();

    const res = await httpRequest(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      proxyUrl,
      timeoutMs: 15_000,
    });

    if (res.ok && res.json?.access_token) {
      const expiresIn = Number(res.json.expires_in) || 3599;
      const expiryDate = new Date(Date.now() + expiresIn * 1000);
      return {
        accessToken: res.json.access_token,
        refreshToken: res.json.refresh_token || refreshToken,
        expiresIn,
        expiryIso: formatIsoOffset(expiryDate),
        expiryMs: expiryDate.getTime(),
        oauthClient: clientKey,
      };
    }

    lastErrMsg = res.json?.error_description || res.json?.error || `HTTP ${res.status}`;
    const canFallback = (res.status === 400 || res.status === 401) && i < order.length - 1;
    if (!canFallback) {
      throw new Error(`刷新 Token 失败: ${lastErrMsg}`);
    }
  }

  throw new Error(`刷新 Token 失败: ${lastErrMsg || '未知错误'}`);
}

export async function exchangeAuthCode(code, redirectUri, proxyUrl = '', clientKey = 'unified') {
  const client = OAUTH_CLIENTS[clientKey] || OAUTH_CLIENTS.unified;
  const form = new URLSearchParams({
    code,
    client_id: client.id,
    client_secret: client.secret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  }).toString();

  const res = await httpRequest(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    proxyUrl,
    timeoutMs: 15_000,
  });

  if (!res.ok || !res.json?.access_token) {
    const errMsg = res.json?.error_description || res.json?.error || `HTTP ${res.status}`;
    throw new Error(`换取授权令牌失败: ${errMsg}`);
  }

  const expiresIn = Number(res.json.expires_in) || 3599;
  const expiryDate = new Date(Date.now() + expiresIn * 1000);
  return {
    accessToken: res.json.access_token,
    refreshToken: res.json.refresh_token || '',
    expiresIn,
    expiryIso: formatIsoOffset(expiryDate),
    expiryMs: expiryDate.getTime(),
    oauthClient: clientKey,
  };
}

export async function fetchUserInfo(accessToken, proxyUrl = '') {
  const res = await httpRequest(USERINFO_URL, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
    proxyUrl,
    timeoutMs: 12_000,
  });
  if (!res.ok || !res.json?.email) {
    throw new Error(`获取账号信息失败 (HTTP ${res.status})`);
  }
  return {
    email: String(res.json.email).trim(),
    name: String(res.json.name || res.json.given_name || '').trim(),
    picture: String(res.json.picture || '').trim(),
  };
}

function parseTierFromLicenses(licenses) {
  if (!Array.isArray(licenses) || licenses.length === 0) return '';
  for (const lic of licenses) {
    if (lic?.tierDisplayName) return String(lic.tierDisplayName).trim();
    const ut = String(lic?.userTier || '').toLowerCase();
    if (ut.includes('ultra')) return 'Google AI Ultra';
    if (ut.includes('pro')) return 'Google AI Pro';
    if (ut.includes('plus')) return 'Google AI Plus';
    if (ut.includes('free')) return 'Free';
  }
  return '';
}

export async function fetchRemoteQuota(accessToken, proxyUrl = '') {
  const baseHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': CLOUDCODE_USER_AGENT,
  };
  const consumerHeaders = {
    ...baseHeaders,
    'X-Aicode-Account-Track': 'consumer',
  };
  const aicodeHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': CLOUDCODE_USER_AGENT,
    'X-Aicode-Account-Track': 'consumer',
  };

  const [assistRes, licRes] = await Promise.all([
    httpRequest(`${DAILY_CLOUDCODE_BASE}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: consumerHeaders,
      body: JSON.stringify({
        metadata: { ideType: 'ANTIGRAVITY' },
      }),
      proxyUrl,
      timeoutMs: 10_000,
    }).catch(() => null),
    httpRequest(AICODE_LICENSES_URL, {
      method: 'GET',
      headers: aicodeHeaders,
      proxyUrl,
      timeoutMs: 10_000,
    }).catch(() => null),
  ]);

  const assist = assistRes?.ok && assistRes?.json ? assistRes.json : null;
  const project = typeof assist?.cloudaicompanionProject === 'string'
    ? assist.cloudaicompanionProject.trim()
    : '';
  const tier = assist?.paidTier?.name
    || parseTierFromLicenses(licRes?.json?.licenses)
    || (assist?.currentTier?.id === 'free-tier' ? 'Free' : assist?.currentTier?.name || '');

  const summaryBody = JSON.stringify(project ? { project } : {});
  const attempts = [
    { base: DAILY_CLOUDCODE_BASE, headers: consumerHeaders },
    { base: PROD_CLOUDCODE_BASE, headers: consumerHeaders },
    { base: DAILY_CLOUDCODE_BASE, headers: baseHeaders },
  ];

  let ccpaErrMsg = '';
  for (const attempt of attempts) {
    try {
      const q = await httpRequest(`${attempt.base}/v1internal:retrieveUserQuotaSummary`, {
        method: 'POST',
        headers: attempt.headers,
        body: summaryBody,
        proxyUrl,
        timeoutMs: 15_000,
      });

      if (q.ok && q.json?.groups) {
        const quota = normalizeQuotaGroups(q.json.groups);
        if (!quota.gemini.weekly && !quota.gemini.h5) {
          try {
            const mRes = await httpRequest(`${attempt.base}/v1internal:fetchAvailableModels`, {
              method: 'POST',
              headers: attempt.headers,
              body: summaryBody,
              proxyUrl,
              timeoutMs: 12_000,
            });
            const models = mRes.ok && mRes.json?.models && typeof mRes.json.models === 'object' ? mRes.json.models : null;
            if (models) {
              const geminiEntry = Object.entries(models).find(([k, v]) =>
                k.toLowerCase().includes('gemini') && typeof v?.quotaInfo?.remainingFraction === 'number',
              );
              if (geminiEntry) {
                const qi = geminiEntry[1].quotaInfo;
                const frac = Math.max(0, Math.min(1, qi.remainingFraction));
                quota.gemini.weekly = {
                  remainingFraction: frac,
                  remainingPct: Math.round(frac * 1000) / 10,
                  resetTime: typeof qi.resetTime === 'string' ? qi.resetTime : null,
                  description: '',
                };
              }
            }
          } catch {}
        }
        return { quota, tier };
      }

      if (!ccpaErrMsg) {
        ccpaErrMsg = q.json?.error?.message || `HTTP ${q.status}`;
      }
    } catch (err) {
      if (!ccpaErrMsg) {
        ccpaErrMsg = err?.message || '';
      }
    }
  }

  let aicodeErrMsg = '';
  try {
    const qRes = await httpRequest(AICODE_QUOTA_URL, {
      method: 'GET',
      headers: aicodeHeaders,
      proxyUrl,
      timeoutMs: 15_000,
    });

    if (qRes.ok && qRes.json) {
      const groups = qRes.json?.quotaSummary?.groups || qRes.json?.groups || null;
      const quota = normalizeQuotaGroups(groups);
      if (!quota.gemini.weekly && !quota.gemini.h5 && Array.isArray(qRes.json?.buckets)) {
        const geminiBucket = qRes.json.buckets.find((b) =>
          String(b?.model?.modelId || '').toLowerCase().includes('gemini')
          && typeof b?.remainingFraction === 'number',
        );
        if (geminiBucket) {
          const frac = Math.max(0, Math.min(1, geminiBucket.remainingFraction));
          quota.gemini.weekly = {
            remainingFraction: frac,
            remainingPct: Math.round(frac * 1000) / 10,
            resetTime: typeof geminiBucket.resetTime === 'string' ? geminiBucket.resetTime : null,
            description: '',
          };
        }
      }
      return { quota, tier };
    }
    aicodeErrMsg = qRes.json?.error?.message || `HTTP ${qRes.status}`;
  } catch (err) {
    aicodeErrMsg = err?.message || '';
  }

  throw new Error(`获取配额失败: ${ccpaErrMsg || aicodeErrMsg || '未知错误'}`);
}

export async function callLocalLsRpc(method, body = {}, timeoutMs = 8000) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) {
    return { ok: false, status: 0, json: null, text: '' };
  }
  try {
    const res = await httpRequest(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-codeium-csrf-token': csrf,
        },
        body: JSON.stringify(body ?? {}),
        timeoutMs,
      },
    );
    return {
      ok: res.ok,
      status: res.status,
      json: res.json,
      text: res.text,
    };
  } catch (err) {
    return { ok: false, status: 0, json: null, text: err?.message || '' };
  }
}

export async function fetchLocalLsSnapshot({ forceRefresh = false } = {}) {
  const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddr || !csrf) return null;

  const [statusRes, quotaRes] = await Promise.all([
    callLocalLsRpc('GetUserStatus', {}, 5000),
    callLocalLsRpc('RetrieveUserQuotaSummary', forceRefresh ? { forceRefresh: true } : {}, 5000),
  ]);

  const userStatus = statusRes.ok ? (statusRes.json?.userStatus || null) : null;
  const groups = quotaRes.ok ? (quotaRes.json?.response?.groups || quotaRes.json?.groups || null) : null;

  if (!userStatus && !groups) return null;
  return {
    email: userStatus?.email ? String(userStatus.email).trim() : '',
    name: userStatus?.name ? String(userStatus.name).trim() : '',
    tier: userStatus?.userTier?.name || userStatus?.planStatus?.planInfo?.planName || '',
    picture: userStatus?.profilePictureUrl || '',
    quota: groups ? normalizeQuotaGroups(groups) : null,
  };
}

let activeOAuthFlow = null;

export function getOAuthFlowStatus() {
  if (!activeOAuthFlow) return { state: 'idle' };
  return {
    state: activeOAuthFlow.state,
    authUrl: activeOAuthFlow.authUrl || '',
    email: activeOAuthFlow.email || '',
    error: activeOAuthFlow.error || '',
  };
}

export function cancelOAuthFlow() {
  if (!activeOAuthFlow) return { state: 'idle' };
  const flow = activeOAuthFlow;
  flow.state = 'cancelled';
  flow.cleanup?.();
  return { state: 'cancelled' };
}

function openExternalUrl(url) {
  execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, () => {});
}

const CALLBACK_SUCCESS_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AGY Accounts - 授权成功</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:#0d0e11; color:#eceef2; font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  .card { max-width:420px; padding:28px 30px; border-radius:14px; background:#16181d; border:1px solid rgba(255,255,255,.1); text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.45); }
  .badge { width:44px; height:44px; margin:0 auto 14px; border-radius:999px; display:grid; place-items:center; background:rgba(34,197,94,.16); color:#4ade80; font-size:22px; font-weight:700; }
  h1 { margin:0 0 8px; font-size:18px; font-weight:600; }
  p { margin:0; color:#9ba1ae; font-size:13.5px; line-height:1.55; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">✓</div>
    <h1>Google 账号授权成功</h1>
    <p>账号与额度已同步到 Antigravity 侧边栏，现在可以关闭此页面并返回。</p>
  </div>
</body>
</html>`;

function buildCallbackErrorHtml(msg) {
  const safe = String(msg || '未知错误').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>授权失败</title></head><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0d0e11;color:#eceef2;font-family:system-ui,sans-serif;"><div style="max-width:420px;padding:24px;border-radius:12px;background:#16181d;border:1px solid rgba(239,68,68,.3);text-align:center;"><h2 style="margin:0 0 8px;color:#f87171;">授权未完成</h2><p style="margin:0;color:#9ba1ae;font-size:13.5px;">${safe}</p></div></body></html>`;
}

export async function startBrowserOAuthFlow({ proxyUrl = '', onSuccess }) {
  if (activeOAuthFlow && activeOAuthFlow.state === 'pending') {
    return getOAuthFlowStatus();
  }

  const csrfState = crypto.randomBytes(16).toString('hex');
  const flow = {
    state: 'pending',
    authUrl: '',
    email: '',
    error: '',
    cleanup: null,
  };
  activeOAuthFlow = flow;

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/oauth-callback') {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const errParam = reqUrl.searchParams.get('error');
      const code = reqUrl.searchParams.get('code');
      const retState = reqUrl.searchParams.get('state');
      if (errParam) {
        throw new Error(`Google 返回错误: ${errParam}`);
      }
      if (!code || retState !== csrfState) {
        throw new Error('回调参数无效或 state 不匹配');
      }

      const addr = server.address();
      const redirectUri = `http://127.0.0.1:${addr.port}/oauth-callback`;
      const tokens = await exchangeAuthCode(code, redirectUri, proxyUrl, 'unified');
      if (!tokens.refreshToken) {
        throw new Error('未获取到 Refresh Token，请在授权页勾选全部权限后重试');
      }
      const user = await fetchUserInfo(tokens.accessToken, proxyUrl);
      let quotaResult = null;
      try {
        quotaResult = await fetchRemoteQuota(tokens.accessToken, proxyUrl);
      } catch {
        quotaResult = null;
      }

      await onSuccess({
        email: user.email,
        name: user.name,
        picture: user.picture,
        tier: quotaResult?.tier || '',
        oauthClient: tokens.oauthClient || 'unified',
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiryIso: tokens.expiryIso,
        expiryMs: tokens.expiryMs,
        expiresIn: tokens.expiresIn,
        quota: quotaResult?.quota || null,
      });

      flow.state = 'success';
      flow.email = user.email;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(CALLBACK_SUCCESS_HTML);
      flow.cleanup?.();
    } catch (err) {
      flow.state = 'error';
      flow.error = err?.message || '授权失败';
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildCallbackErrorHtml(flow.error));
      flow.cleanup?.();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const redirectUri = `http://127.0.0.1:${addr.port}/oauth-callback`;
  const params = new URLSearchParams({
    client_id: OAUTH_CLIENTS.unified.id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'select_account consent',
    state: csrfState,
  });
  flow.authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  const timer = setTimeout(() => {
    if (flow.state === 'pending') {
      flow.state = 'error';
      flow.error = '授权超时（5 分钟内未完成登录）';
    }
    flow.cleanup?.();
  }, 5 * 60_000);
  timer.unref?.();

  flow.cleanup = () => {
    clearTimeout(timer);
    try {
      server.close();
    } catch {}
  };

  openExternalUrl(flow.authUrl);
  return getOAuthFlowStatus();
}
