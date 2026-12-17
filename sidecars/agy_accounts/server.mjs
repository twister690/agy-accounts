import { existsSync, readFileSync, statSync, watchFile, unwatchFile } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');

const { detectSystemProxy, resolveProxyUrl } = await import(pathToFileURL(join(ROOT, 'core', 'proxy.mjs')).href);
const { cancelOAuthFlow, getOAuthFlowStatus, startBrowserOAuthFlow } = await import(pathToFileURL(join(ROOT, 'core', 'oauth.mjs')).href);
const { deleteAccount, readVault, sanitizeAccount, updateAccount, updateSettings, upsertAccount } = await import(pathToFileURL(join(ROOT, 'core', 'vault.mjs')).href);
const {
  captureCurrentAccount,
  enableDockAndRestart,
  getActiveSessionEmail,
  importAccountsFromText,
  patchAntigravityShortcuts,
  refreshAccountQuota,
  refreshAllQuotas,
  restartAntigravityApp,
  switchToAccount,
} = await import(pathToFileURL(join(ROOT, 'core', 'switcher.mjs')).href);
const { startDockInjector } = await import(pathToFileURL(join(ROOT, 'core', 'dock_injector.mjs')).href);
const {
  applyPluginUpdate,
  checkForUpdates,
  getUpdateState,
  isUpdateInProgress,
} = await import(pathToFileURL(join(ROOT, 'core', 'updater.mjs')).href);

let dockInjector = null;
let bgOAuthPoll = null;
let bgUpdateTimer = null;
let isSwitching = false;
let lastStableState = null;

function loadHtml({ standalone = false } = {}) {
  const htmlPath = join(ROOT, 'ui', 'app.html');
  if (!existsSync(htmlPath)) {
    return '<!doctype html><html><body><h3>ui/app.html not found</h3></body></html>';
  }
  let html = readFileSync(htmlPath, 'utf8');
  if (standalone) {
    html = html.replace('<script src="/preload.js"></script>', '<script>window.__AGY_STANDALONE__=true;</script>');
  }
  return html;
}

async function buildStatePayload({ autoCapture = false } = {}) {
  if (isSwitching && lastStableState) {
    return lastStableState;
  }
  let vault = readVault();
  const [proxyUrl, detectedProxy, session] = await Promise.all([
    resolveProxyUrl(vault.settings),
    detectSystemProxy(),
    getActiveSessionEmail(),
  ]);

  if (autoCapture && vault.accounts.length === 0 && session.nativeCred) {
    try {
      await captureCurrentAccount(proxyUrl);
      vault = readVault();
    } catch {}
  }

  // Merge live active-account quota & metadata from local Antigravity LS
  if (session.lsSnap?.email && session.lsSnap?.quota) {
    const lsEmailNorm = session.lsSnap.email.toLowerCase();
    const idx = vault.accounts.findIndex((a) => String(a.email || '').trim().toLowerCase() === lsEmailNorm);
    if (idx >= 0) {
      const prev = vault.accounts[idx];
      const nextQuota = {
        ...(prev.quota || { gemini: { h5: null, weekly: null, displayName: 'Gemini Models' }, claude: { h5: null, weekly: null, displayName: 'Claude & GPT' } }),
        updatedAt: Date.now(),
      };
      if (session.lsSnap.quota.gemini?.h5 || session.lsSnap.quota.gemini?.weekly) {
        nextQuota.gemini = session.lsSnap.quota.gemini;
      }
      if (session.lsSnap.quota.claude?.h5 || session.lsSnap.quota.claude?.weekly) {
        nextQuota.claude = session.lsSnap.quota.claude;
      }
      const nextTier = session.lsSnap.tier || prev.tier;
      const nextName = prev.name || session.lsSnap.name || '';
      const nextPic = prev.picture || session.lsSnap.picture || '';
      const bucketSig = (b) => `${b?.remainingPct ?? ''}|${b?.resetTime ?? ''}`;
      const quotaSig = (q) => [
        bucketSig(q?.gemini?.h5),
        bucketSig(q?.gemini?.weekly),
        bucketSig(q?.claude?.h5),
        bucketSig(q?.claude?.weekly),
      ].join(';;');
      const changed =
        quotaSig(prev.quota) !== quotaSig(nextQuota) ||
        nextTier !== prev.tier ||
        nextName !== prev.name ||
        nextPic !== prev.picture;

      if (changed) {
        vault.accounts[idx] = updateAccount(prev.id, {
          quota: nextQuota,
          tier: nextTier,
          name: nextName,
          picture: nextPic,
        });
      }
    }
  }

  const activeEmail = session.effectiveEmail || '';
  const accounts = vault.accounts.map((a) => sanitizeAccount(a, activeEmail));

  const payload = {
    ok: true,
    activeEmail,
    lsEmail: session.lsEmail || '',
    credEmail: session.credEmail || '',
    detectedProxy,
    effectiveProxy: proxyUrl,
    settings: vault.settings,
    oauth: getOAuthFlowStatus(),
    accounts,
    dockStatus: dockInjector?.status?.() || 'standalone',
    update: getUpdateState(),
    serverTime: Date.now(),
  };
  if (!isSwitching) {
    lastStableState = payload;
  }
  return payload;
}

async function handleApi(route, method, body = {}) {
  const vault = readVault();
  const proxyUrl = await resolveProxyUrl(vault.settings);

  if (route === '/api/state' && method === 'GET') {
    return buildStatePayload({ autoCapture: true });
  }

  if (route === '/api/capture-current' && method === 'POST') {
    const acc = await captureCurrentAccount(proxyUrl);
    const state = await buildStatePayload();
    return { ...state, capturedEmail: acc.email };
  }

  if (route === '/api/refresh' && method === 'POST') {
    if (body?.id) {
      await refreshAccountQuota(body.id, proxyUrl);
    } else {
      await refreshAllQuotas(proxyUrl);
    }
    return buildStatePayload();
  }

  if (route === '/api/switch' && method === 'POST') {
    if (!body?.id) throw new Error('缺少目标账号 id');
    void dockInjector?.armPostSwitchDismiss?.(20000);
    isSwitching = true;
    let result;
    try {
      result = await switchToAccount(body.id, proxyUrl);
    } finally {
      isSwitching = false;
    }
    const state = await buildStatePayload();
    return { ...state, switchResult: result };
  }

  if (route === '/api/oauth/start' && method === 'POST') {
    const oauth = await startBrowserOAuthFlow({
      proxyUrl,
      onSuccess: async (accData) => {
        upsertAccount(accData);
      },
    });
    return { ok: true, oauth };
  }

  if (route === '/api/oauth/status' && method === 'GET') {
    const oauth = getOAuthFlowStatus();
    if (oauth.state === 'success') {
      return buildStatePayload();
    }
    return { ok: true, oauth };
  }

  if (route === '/api/oauth/cancel' && method === 'POST') {
    return { ok: true, oauth: cancelOAuthFlow() };
  }

  if (route === '/api/import' && method === 'POST') {
    const res = await importAccountsFromText(body?.text || '', proxyUrl);
    const state = await buildStatePayload();
    return { ...state, importResult: res };
  }

  if (route === '/api/account/update' && method === 'POST') {
    if (!body?.id) throw new Error('缺少账号 id');
    updateAccount(body.id, { alias: typeof body.alias === 'string' ? body.alias.trim() : '' });
    return buildStatePayload();
  }

  if (route === '/api/account/delete' && method === 'POST') {
    if (!body?.id) throw new Error('缺少账号 id');
    deleteAccount(body.id);
    return buildStatePayload();
  }

  if (route === '/api/settings' && method === 'POST') {
    const allowedSync = [0, 1, 3, 5, 10];
    const parsedSync = body?.autoSyncMinutes !== undefined ? Number(body.autoSyncMinutes) : undefined;
    updateSettings({
      ...(body?.proxyMode ? { proxyMode: body.proxyMode } : {}),
      ...(body?.customProxy !== undefined ? { customProxy: String(body.customProxy).trim() } : {}),
      ...(body?.sortBy ? { sortBy: body.sortBy } : {}),
      ...(Number.isInteger(parsedSync) && allowedSync.includes(parsedSync) ? { autoSyncMinutes: parsedSync } : {}),
    });
    return buildStatePayload();
  }

  if (route === '/api/restart-app' && method === 'POST') {
    return await restartAntigravityApp();
  }

  if (route === '/api/enable-dock' && method === 'POST') {
    return await enableDockAndRestart();
  }

  if (route === '/api/patch-shortcuts' && method === 'POST') {
    return await patchAntigravityShortcuts();
  }

  if (route === '/api/update/check' && method === 'POST') {
    const vault = readVault();
    const proxyUrl = await resolveProxyUrl(vault.settings);
    const update = await checkForUpdates(proxyUrl, { force: true });
    const st = await buildStatePayload();
    return { ...st, update };
  }

  if (route === '/api/update/apply' && method === 'POST') {
    const vault = readVault();
    const proxyUrl = await resolveProxyUrl(vault.settings);
    const res = await applyPluginUpdate(proxyUrl);
    const st = await buildStatePayload();
    if (res.updated) {
      void dockInjector?.pushState?.(st, { text: `已更新至 v${res.toVersion}，正在重载…`, kind: 'info' });
      setTimeout(() => {
        Promise.resolve(dockInjector?.stop?.()).finally(() => process.exit(0));
      }, 600);
    }
    return { ...st, updateResult: res };
  }

  throw new Error(`未知接口: ${method} ${route}`);
}

function wrapHandler(route, method) {
  return async (data) => {
    try {
      const result = await handleApi(route, method, data || {});
      if (method === 'POST' && route !== '/api/restart-app' && result?.ok && result?.accounts) {
        void dockInjector?.pushState?.(result);
      }
      return result;
    } catch (err) {
      return { ok: false, error: err?.message || '操作失败' };
    }
  };
}

function installEpipeGuard() {
  const ignore = (err) => {
    if (err?.code === 'EPIPE') return;
    throw err;
  };
  process.stdout?.on?.('error', ignore);
  process.stderr?.on?.('error', ignore);
}

function startSelfReload(files, onChange) {
  const mtimes = new Map();
  for (const f of files) {
    if (!existsSync(f)) continue;
    mtimes.set(f, statSync(f).mtimeMs);
    watchFile(f, { interval: 1500 }, (curr) => {
      if (curr.mtimeMs !== mtimes.get(f)) onChange();
    });
  }
  return () => files.forEach((f) => unwatchFile(f));
}

async function startSidecar() {
  installEpipeGuard();
  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => loadHtml({ standalone: false }));

  const routes = [
    ['/api/state', 'GET'],
    ['/api/capture-current', 'POST'],
    ['/api/refresh', 'POST'],
    ['/api/switch', 'POST'],
    ['/api/oauth/start', 'POST'],
    ['/api/oauth/status', 'GET'],
    ['/api/oauth/cancel', 'POST'],
    ['/api/import', 'POST'],
    ['/api/account/update', 'POST'],
    ['/api/account/delete', 'POST'],
    ['/api/settings', 'POST'],
    ['/api/restart-app', 'POST'],
    ['/api/enable-dock', 'POST'],
    ['/api/patch-shortcuts', 'POST'],
    ['/api/update/check', 'POST'],
    ['/api/update/apply', 'POST'],
  ];

  for (const [route, method] of routes) {
    app.api(route, wrapHandler(route, method), method);
  }

  const stopWatch = startSelfReload(
    [
      join(ROOT, 'ui', 'app.html'),
      join(ROOT, 'core', 'proxy.mjs'),
      join(ROOT, 'core', 'oauth.mjs'),
      join(ROOT, 'core', 'vault.mjs'),
      join(ROOT, 'core', 'switcher.mjs'),
      join(ROOT, 'core', 'dock_injector.mjs'),
      join(ROOT, 'core', 'updater.mjs'),
    ],
    () => {
      if (isUpdateInProgress()) return;
      stopWatch();
      if (bgOAuthPoll) clearInterval(bgOAuthPoll);
      if (bgSyncTimer) clearTimeout(bgSyncTimer);
      if (bgActiveTimer) clearInterval(bgActiveTimer);
      if (bgUpdateTimer) clearInterval(bgUpdateTimer);
      Promise.resolve(dockInjector?.stop?.()).finally(() => process.exit(0));
    },
  );

  let lastBgFullSyncAt = Date.now();
  const handleDockAction = async (payload) => {
    const vault = readVault();
    const proxyUrl = await resolveProxyUrl(vault.settings);
    const type = payload?.type;

    if (type === 'open') {
      const st = await buildStatePayload({ autoCapture: true });
      const oldest = (st.accounts || []).length > 0
        ? Math.min(...st.accounts.map((a) => Number(a?.quota?.updatedAt || 0)))
        : 0;
      if (st.accounts.length > 0 && (!oldest || Date.now() - oldest > 60_000)) {
        refreshAllQuotas(proxyUrl)
          .then(() => buildStatePayload())
          .then((next) => {
            lastBgFullSyncAt = Date.now();
            void dockInjector?.pushState?.(next);
          })
          .catch(() => {});
      }
      return { state: st };
    }

    if (type === 'refresh') {
      await refreshAllQuotas(proxyUrl);
      lastBgFullSyncAt = Date.now();
      return { state: await buildStatePayload() };
    }

    if (type === 'switch' && payload?.id) {
      void dockInjector?.armPostSwitchDismiss?.(20000);
      isSwitching = true;
      let sw;
      try {
        sw = await switchToAccount(payload.id, proxyUrl);
      } finally {
        isSwitching = false;
      }
      const st = await buildStatePayload();
      return {
        state: st,
        toast: {
          text: sw.message,
          kind: sw.hotReloaded ? 'info' : 'warn',
          needsRestart: Boolean(sw.needsRestart),
          hostRefresh: Boolean(sw.hotReloaded),
        },
      };
    }

    if (type === 'oauth_start') {
      await startBrowserOAuthFlow({
        proxyUrl,
        onSuccess: async (accData) => {
          upsertAccount(accData);
        },
      });
      if (bgOAuthPoll) clearInterval(bgOAuthPoll);
      bgOAuthPoll = setInterval(async () => {
        const oa = getOAuthFlowStatus();
        if (oa.state === 'success') {
          clearInterval(bgOAuthPoll);
          bgOAuthPoll = null;
          const st = await buildStatePayload();
          void dockInjector?.pushState?.(st, { text: `已授权并添加 ${oa.email || '账号'}`, kind: 'info' });
        } else if (oa.state === 'error' || oa.state === 'cancelled') {
          clearInterval(bgOAuthPoll);
          bgOAuthPoll = null;
          if (oa.state === 'error') {
            const st = await buildStatePayload();
            void dockInjector?.pushState?.(st, { text: oa.error || '浏览器授权失败', kind: 'err' });
          }
        }
      }, 1400);
      bgOAuthPoll.unref?.();
      return null;
    }

    if (type === 'restart_app') {
      await restartAntigravityApp();
      return { toast: { text: '正在带参数重启 Antigravity…', kind: 'info' } };
    }

    if (type === 'check_update') {
      const upd = await checkForUpdates(proxyUrl, { force: true });
      const st = await buildStatePayload();
      return {
        state: st,
        toast: {
          text: upd.hasUpdate
            ? `发现新版本 v${upd.latestVersion}`
            : (upd.status === 'error' ? (upd.error || '检查更新失败') : `已是最新版本 v${upd.currentVersion}`),
          kind: upd.status === 'error' ? 'warn' : 'info',
        },
      };
    }

    if (type === 'apply_update') {
      const res = await applyPluginUpdate(proxyUrl);
      const st = await buildStatePayload();
      if (res.updated) {
        setTimeout(() => {
          Promise.resolve(dockInjector?.stop?.()).finally(() => process.exit(0));
        }, 600);
        return {
          state: st,
          toast: { text: `已更新至 v${res.toVersion}，正在重载…`, kind: 'info' },
        };
      }
      return {
        state: st,
        toast: { text: `已是最新版本 v${res.toVersion}`, kind: 'info' },
      };
    }
    return null;
  };

  dockInjector = startDockInjector({
    getState: () => buildStatePayload({ autoCapture: true }),
    onAction: handleDockAction,
  });

  // Keep bottom-left card live even when right sidebar is never opened
  const bgActiveTimer = setInterval(() => {
    if (isSwitching || dockInjector?.status?.() !== 'connected') return;
    buildStatePayload({ autoCapture: true })
      .then((st) => dockInjector?.pushState?.(st))
      .catch(() => {});
  }, 45_000);
  bgActiveTimer.unref?.();

  let bgSyncTimer = null;
  const scheduleBgFullSync = () => {
    const mins = Number(readVault().settings?.autoSyncMinutes ?? 3);
    const delayMs = mins > 0 ? mins * 60_000 : 60_000;
    bgSyncTimer = setTimeout(async () => {
      try {
        const v = readVault();
        const m = Number(v.settings?.autoSyncMinutes ?? 3);
        if (m > 0 && dockInjector?.status?.() === 'connected' && v.accounts.length > 0 && Date.now() - lastBgFullSyncAt >= m * 60_000 - 5000) {
          const proxyUrl = await resolveProxyUrl(v.settings);
          await refreshAllQuotas(proxyUrl);
          lastBgFullSyncAt = Date.now();
          const st = await buildStatePayload();
          await dockInjector?.pushState?.(st);
        }
      } catch {}
      scheduleBgFullSync();
    }, delayMs);
    bgSyncTimer.unref?.();
  };
  scheduleBgFullSync();

  const runSilentUpdateCheck = async () => {
    try {
      const v = readVault();
      const proxyUrl = await resolveProxyUrl(v.settings);
      const upd = await checkForUpdates(proxyUrl);
      if (upd.hasUpdate && dockInjector?.status?.() === 'connected') {
        const st = await buildStatePayload();
        void dockInjector?.pushState?.(st);
      }
    } catch {}
  };
  setTimeout(() => { void runSilentUpdateCheck(); }, 5000).unref?.();
  bgUpdateTimer = setInterval(() => { void runSilentUpdateCheck(); }, 6 * 60 * 60_000);
  bgUpdateTimer.unref?.();

  await app.run();
}

function startStandalone(port = 4199) {
  installEpipeGuard();
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(loadHtml({ standalone: true }));
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let body = {};
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw ? JSON.parse(raw) : {};
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
        return;
      }

      try {
        const result = await handleApi(url.pathname, req.method, body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || '操作失败' }));
      }
    });
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[agy-accounts] standalone listening on http://127.0.0.1:${port}`);
  });
}

const standaloneIdx = process.argv.indexOf('--standalone');
if (standaloneIdx >= 0) {
  const port = Number(process.argv[standaloneIdx + 1]) || 4199;
  startStandalone(port);
} else {
  startSidecar().catch((err) => {
    console.error('[agy-accounts] fatal:', err);
    process.exit(1);
  });
}
