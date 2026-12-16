import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  callLocalLsRpc,
  fetchLocalLsSnapshot,
  fetchRemoteQuota,
  fetchUserInfo,
  refreshAccessToken,
} from './oauth.mjs';
import { readVault, updateAccount, upsertAccount } from './vault.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WINCRED_PS1 = join(__dirname, 'wincred.ps1');
const UNIFIED_SESSION_FLAG = join(homedir(), '.gemini', 'antigravity-unified-session');

function syncUnifiedSessionFlag(isUnified) {
  if (isUnified) {
    mkdirSync(dirname(UNIFIED_SESSION_FLAG), { recursive: true });
    writeFileSync(UNIFIED_SESSION_FLAG, '', 'utf8');
  } else if (existsSync(UNIFIED_SESSION_FLAG)) {
    unlinkSync(UNIFIED_SESSION_FLAG);
  }
}

function runWinCred(action, stdinText = '', slot = 'legacy') {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WINCRED_PS1, action, slot],
      { encoding: 'utf8', windowsHide: true, timeout: 12_000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve(stdout || '');
      },
    );
    if (action === 'write') {
      child.stdin.write(stdinText, 'utf8');
      child.stdin.end();
    }
  });
}

export async function readNativeCredential() {
  const preferUnified = existsSync(UNIFIED_SESSION_FLAG);
  const order = preferUnified ? ['unified', 'legacy'] : ['legacy', 'unified'];
  for (const slot of order) {
    try {
      const raw = await runWinCred('read', '', slot);
      const trimmed = raw.replace(/^\uFEFF/, '').trim();
      if (!trimmed || trimmed === '{}') continue;
      const parsed = JSON.parse(trimmed);
      if (parsed?.token) {
        return { ...parsed, _slot: slot };
      }
    } catch {}
  }
  return null;
}

export async function writeNativeCredential(credObj, slot = 'legacy') {
  const out = await runWinCred('write', JSON.stringify(credObj), slot);
  let parsed = null;
  try {
    parsed = JSON.parse(out.trim());
  } catch {
    parsed = null;
  }
  if (!parsed?.ok) {
    throw new Error(parsed?.error || '写入 Windows 凭据失败');
  }
  syncUnifiedSessionFlag(slot === 'unified');
  return true;
}

export async function getActiveSessionEmail() {
  const [lsSnap, nativeCred] = await Promise.all([
    fetchLocalLsSnapshot().catch(() => null),
    readNativeCredential().catch(() => null),
  ]);
  return {
    lsEmail: lsSnap?.email || '',
    credEmail: nativeCred?.id_token_email || '',
    effectiveEmail: lsSnap?.email || nativeCred?.id_token_email || '',
    lsSnap,
    nativeCred,
  };
}

export async function captureCurrentAccount(proxyUrl = '') {
  const [nativeCred, lsSnap] = await Promise.all([
    readNativeCredential(),
    fetchLocalLsSnapshot().catch(() => null),
  ]);

  if (!nativeCred?.token?.refresh_token && !nativeCred?.token?.access_token) {
    throw new Error('未检测到当前 Antigravity 登录凭据');
  }

  let email = nativeCred.id_token_email || lsSnap?.email || '';
  let name = lsSnap?.name || '';
  let picture = lsSnap?.picture || '';
  let tier = lsSnap?.tier || '';
  let quota = lsSnap?.quota || null;

  const accessToken = nativeCred.token.access_token || '';
  if (accessToken && (!email || !picture)) {
    try {
      const info = await fetchUserInfo(accessToken, proxyUrl);
      email = email || info.email;
      name = name || info.name;
      picture = picture || info.picture;
    } catch {}
  }

  if (accessToken && (!quota || !tier)) {
    try {
      const remote = await fetchRemoteQuota(accessToken, proxyUrl);
      quota = quota || remote.quota;
      tier = tier || remote.tier;
    } catch {}
  }

  if (!email) {
    throw new Error('无法识别当前账号邮箱');
  }

  const oauthClient = (nativeCred.unified || nativeCred._slot === 'unified') ? 'unified' : 'legacy';
  const expiryMs = nativeCred.token.expiry ? Date.parse(nativeCred.token.expiry) : 0;
  return upsertAccount({
    email,
    name,
    picture,
    tier,
    oauthClient,
    accessToken: nativeCred.token.access_token || '',
    refreshToken: nativeCred.token.refresh_token || '',
    expiryIso: nativeCred.token.expiry || '',
    expiryMs: Number.isFinite(expiryMs) ? expiryMs : 0,
    expiresIn: nativeCred.token.expires_in || 3599,
    quota,
    lastError: '',
  });
}

async function ensureFreshAccessToken(acc, proxyUrl = '') {
  const now = Date.now();
  if (acc.accessToken && acc.expiryMs && acc.expiryMs - now > 5 * 60_000) {
    return acc;
  }
  if (!acc.refreshToken) {
    throw new Error('缺少 Refresh Token，请重新授权');
  }
  const refreshed = await refreshAccessToken(acc.refreshToken, proxyUrl, acc.oauthClient || '');
  return updateAccount(acc.id, {
    oauthClient: refreshed.oauthClient,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    expiryIso: refreshed.expiryIso,
    expiryMs: refreshed.expiryMs,
    expiresIn: refreshed.expiresIn,
    lastError: '',
  });
}

export async function refreshAccountQuota(accountId, proxyUrl = '') {
  const vault = readVault();
  const target = vault.accounts.find((a) => a.id === accountId);
  if (!target) throw new Error('未找到账号');

  try {
    const fresh = await ensureFreshAccessToken(target, proxyUrl);
    const [remote, userInfo, lsSnap] = await Promise.all([
      fetchRemoteQuota(fresh.accessToken, proxyUrl),
      (!fresh.picture || !fresh.name) ? fetchUserInfo(fresh.accessToken, proxyUrl).catch(() => null) : Promise.resolve(null),
      fetchLocalLsSnapshot().catch(() => null),
    ]);

    const isLsSame = lsSnap?.email && lsSnap.email.toLowerCase() === fresh.email.toLowerCase();
    const mergedQuota = { ...remote.quota };
    if (isLsSame && lsSnap?.quota) {
      if (lsSnap.quota.gemini?.h5 || lsSnap.quota.gemini?.weekly) {
        mergedQuota.gemini = lsSnap.quota.gemini;
      }
      if (lsSnap.quota.claude?.h5 || lsSnap.quota.claude?.weekly) {
        mergedQuota.claude = lsSnap.quota.claude;
      }
    }
    return updateAccount(fresh.id, {
      quota: mergedQuota,
      tier: (isLsSame && lsSnap.tier) ? lsSnap.tier : (remote.tier || fresh.tier),
      name: userInfo?.name || (isLsSame ? lsSnap.name : '') || fresh.name,
      picture: userInfo?.picture || (isLsSame ? lsSnap.picture : '') || fresh.picture,
      lastError: '',
    });
  } catch (err) {
    return updateAccount(target.id, {
      lastError: err?.message || '刷新失败',
    });
  }
}

export async function refreshAllQuotas(proxyUrl = '') {
  const vault = readVault();
  const queue = [...vault.accounts];
  const results = [];
  const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next) {
        results.push(await refreshAccountQuota(next.id, proxyUrl));
      }
    }
  });
  await Promise.all(workers);
  return results;
}

export async function switchToAccount(accountId, proxyUrl = '') {
  try {
    await captureCurrentAccount(proxyUrl);
  } catch {}

  const vault = readVault();
  const target = vault.accounts.find((a) => a.id === accountId);
  if (!target) throw new Error('未找到目标账号');

  const fresh = await ensureFreshAccessToken(target, proxyUrl);
  const targetEmailNorm = fresh.email.toLowerCase();
  const isUnified = fresh.oauthClient === 'unified';
  const slot = isUnified ? 'unified' : 'legacy';
  const makePayload = () => ({
    token: {
      access_token: fresh.accessToken,
      token_type: 'Bearer',
      refresh_token: fresh.refreshToken,
      expiry: fresh.expiryIso,
      expires_in: fresh.expiresIn || 3599,
    },
    auth_method: 'consumer',
    ...(isUnified ? { unified: true } : {}),
    id_token_email: fresh.email,
    writer_id: crypto.randomBytes(32).toString('base64url'),
  });

  // Stage 1: Write credential + trigger LS syncWithStoredToken via GetAuthStatus / HasAuthToken
  await writeNativeCredential(makePayload(), slot);
  await Promise.all([
    callLocalLsRpc('GetAuthStatus', {}, 8000),
    callLocalLsRpc('HasAuthToken', {}, 5000),
  ]);

  let hotReloaded = false;
  let method = 'none';
  let activeEmail = '';

  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 600));
    const snap = await fetchLocalLsSnapshot({ forceRefresh: true }).catch(() => null);
    if (snap?.email) {
      activeEmail = snap.email;
      if (snap.email.toLowerCase() === targetEmailNorm && Boolean(snap.quota)) {
        hotReloaded = true;
        method = 'sync';
        break;
      }
    }
  }

  // Stage 2: Fallback hot-reload via AuthLogout -> immediate CredWrite -> GetAuthStatus
  if (!hotReloaded) {
    await callLocalLsRpc('AuthLogout', {}, 8000);
    await writeNativeCredential(makePayload(), slot);
    await callLocalLsRpc('GetAuthStatus', {}, 10_000);

    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 700));
      const snap = await fetchLocalLsSnapshot({ forceRefresh: true }).catch(() => null);
      if (snap?.email) {
        activeEmail = snap.email;
        if (snap.email.toLowerCase() === targetEmailNorm && Boolean(snap.quota)) {
          hotReloaded = true;
          method = 'logout-restore';
          break;
        }
      }
    }
  }

  // Refresh target quota in background/inline so UI is up-to-date
  await refreshAccountQuota(fresh.id, proxyUrl).catch(() => null);

  return {
    ok: true,
    targetEmail: fresh.email,
    activeEmail: activeEmail || fresh.email,
    hotReloaded,
    method,
    needsRestart: !hotReloaded,
    message: hotReloaded
      ? `已无感切换至 ${fresh.email}`
      : `已写入 ${fresh.email} 登录凭据，若当前会话未自动刷新可点击重启生效`,
  };
}

export async function importAccountsFromText(text, proxyUrl = '') {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('请输入 Refresh Token 或 JSON');

  const tokens = [];
  if (raw.startsWith('[') || raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of list) {
      const rt = item?.refresh_token || item?.refreshToken || item?.token?.refresh_token;
      if (typeof rt === 'string' && rt.trim()) tokens.push(rt.trim());
    }
  } else {
    for (const line of raw.split(/\r?\n/)) {
      const cleaned = line.trim().replace(/^["']|["'],?$/g, '');
      if (cleaned) tokens.push(cleaned);
    }
  }

  if (tokens.length === 0) throw new Error('未识别到有效的 Refresh Token');

  const imported = [];
  const errors = [];
  for (const rt of tokens) {
    try {
      const tok = await refreshAccessToken(rt, proxyUrl);
      const user = await fetchUserInfo(tok.accessToken, proxyUrl);
      const remote = await fetchRemoteQuota(tok.accessToken, proxyUrl).catch(() => null);
      const acc = upsertAccount({
        email: user.email,
        name: user.name,
        picture: user.picture,
        tier: remote?.tier || '',
        oauthClient: tok.oauthClient || '',
        accessToken: tok.accessToken,
        refreshToken: tok.refreshToken,
        expiryIso: tok.expiryIso,
        expiryMs: tok.expiryMs,
        expiresIn: tok.expiresIn,
        quota: remote?.quota || null,
        lastError: '',
      });
      imported.push(acc.email);
    } catch (err) {
      errors.push(err?.message || '导入失败');
    }
  }

  return { imported, errors };
}

export async function resolveAntigravityLaunchSpec() {
  const probePs = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$exePath = ''",
    "$liveArgs = ''",
    "$main = Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | Where-Object { $_.CommandLine -and ($_.CommandLine -notmatch '--type=') -and ($_.CommandLine -notmatch '--import=') } | Select-Object -First 1",
    'if ($main) {',
    '  $exePath = [string]$main.ExecutablePath',
    '  $cmd = [string]$main.CommandLine',
    '  if ($cmd -match \'^\\s*"[^"]+"\\s*(.*)$\') { $liveArgs = $matches[1].Trim() }',
    "  elseif ($cmd -match '^\\s*\\S+\\s*(.*)$') { $liveArgs = $matches[1].Trim() }",
    '}',
    "$shortcutArgs = ''",
    '$sh = New-Object -ComObject WScript.Shell',
    '$dirs = @(',
    '  "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs",',
    '  "$env:USERPROFILE\\Desktop",',
    '  "$env:PUBLIC\\Desktop",',
    '  "$env:APPDATA\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar"',
    ')',
    'foreach ($d in $dirs) {',
    '  if (-not (Test-Path $d)) { continue }',
    "  Get-ChildItem $d -Recurse -Filter '*Antigravity*.lnk' -ErrorAction SilentlyContinue | ForEach-Object {",
    '    $lnk = $sh.CreateShortcut($_.FullName)',
    '    $t = [string]$lnk.TargetPath',
    '    $a = ([string]$lnk.Arguments).Trim()',
    "    if ($t -match '\\\\Antigravity\\.exe$' -and $a) {",
    "      if ($a -match '--remote-debugging-port') { $shortcutArgs = $a }",
    '      elseif (-not $shortcutArgs) { $shortcutArgs = $a }',
    '    }',
    '  }',
    '}',
    '@{ exePath = $exePath; liveArgs = $liveArgs; shortcutArgs = $shortcutArgs } | ConvertTo-Json -Compress',
  ].join('\n');

  const probeB64 = Buffer.from(probePs, 'utf16le').toString('base64');
  let probe = { exePath: '', liveArgs: '', shortcutArgs: '' };
  try {
    const out = await new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', probeB64],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 },
        (err, stdout) => (err ? reject(err) : resolve(stdout || '')),
      );
    });
    const parsed = JSON.parse(String(out).replace(/^\uFEFF/, '').trim() || '{}');
    probe = {
      exePath: String(parsed?.exePath || '').trim(),
      liveArgs: String(parsed?.liveArgs || '').trim(),
      shortcutArgs: String(parsed?.shortcutArgs || '').trim(),
    };
  } catch {}

  const candidates = [
    probe.exePath,
    join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe'),
    join(homedir(), 'AppData', 'Local', 'Programs', 'antigravity', 'Antigravity.exe'),
    join(process.env.ProgramFiles || '', 'Antigravity', 'Antigravity.exe'),
  ];
  const exePath = candidates.find((p) => p && existsSync(p));
  if (!exePath) {
    throw new Error('未找到 Antigravity.exe 安装路径');
  }

  let args = probe.liveArgs;
  if (probe.shortcutArgs && !args.includes('--remote-debugging-port')) {
    const existing = new Set(args.split(/\s+/).filter(Boolean));
    const extras = probe.shortcutArgs.split(/\s+/).filter((tok) => tok && !existing.has(tok));
    if (extras.length > 0) {
      args = [args, ...extras].filter(Boolean).join(' ').trim();
    }
  }

  return { exePath, args };
}

export async function patchAntigravityShortcuts() {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '$sh = New-Object -ComObject WScript.Shell',
    '$dirs = @(',
    '  "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs",',
    '  "$env:USERPROFILE\\Desktop",',
    '  "$env:PUBLIC\\Desktop",',
    '  "$env:APPDATA\\Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar"',
    ')',
    '$patched = 0',
    '$alreadyOk = 0',
    '$failed = 0',
    '$total = 0',
    'foreach ($d in $dirs) {',
    '  if (-not (Test-Path $d)) { continue }',
    "  $files = Get-ChildItem $d -Recurse -Filter '*Antigravity*.lnk' -ErrorAction SilentlyContinue",
    '  foreach ($f in $files) {',
    '    try {',
    '      $lnk = $sh.CreateShortcut($f.FullName)',
    '      $t = [string]$lnk.TargetPath',
    "      if ($t -notmatch '\\\\(Antigravity|AntigravityLauncher)\\.exe$') { continue }",
    '      $total++',
    '      $a = ([string]$lnk.Arguments).Trim()',
    "      if ($a -match '--remote-debugging-port') {",
    '        $alreadyOk++',
    '      } else {',
    "        $lnk.Arguments = if ($a) { \"$a --remote-debugging-port=0\" } else { '--remote-debugging-port=0' }",
    '        $lnk.Save()',
    '        $patched++',
    '      }',
    '    } catch {',
    '      $failed++',
    '    }',
    '  }',
    '}',
    '@{ ok = $true; patched = $patched; alreadyOk = $alreadyOk; failed = $failed; total = $total } | ConvertTo-Json -Compress',
  ].join('\n');

  const b64 = Buffer.from(ps, 'utf16le').toString('base64');
  const out = await new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      (err, stdout, stderr) => (err ? reject(new Error(stderr?.trim() || err.message)) : resolve(stdout || '')),
    );
  });

  const parsed = JSON.parse(String(out).replace(/^\uFEFF/, '').trim() || '{}');
  return {
    ok: true,
    patched: Number(parsed.patched) || 0,
    alreadyOk: Number(parsed.alreadyOk) || 0,
    failed: Number(parsed.failed) || 0,
    total: Number(parsed.total) || 0,
  };
}

export async function restartAntigravityApp({ ensureDebugPort = false } = {}) {
  const spec = await resolveAntigravityLaunchSpec();
  const exePath = spec.exePath;
  let args = spec.args || '';
  if (ensureDebugPort && !args.includes('--remote-debugging-port')) {
    args = [args, '--remote-debugging-port=0'].filter(Boolean).join(' ').trim();
  }

  const escapedExe = exePath.replace(/'/g, "''");
  const startLine = args
    ? `Start-Process -FilePath '${escapedExe}' -ArgumentList '${args.replace(/'/g, "''")}'`
    : `Start-Process -FilePath '${escapedExe}'`;

  const innerPs = [
    'Start-Sleep -Milliseconds 450',
    'Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue',
    "Get-Process -Name 'Antigravity','language_server' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
    '$deadline = (Get-Date).AddSeconds(6)',
    'while ((Get-Date) -lt $deadline) {',
    "  $alive = Get-Process -Name 'Antigravity','language_server' -ErrorAction SilentlyContinue",
    '  if (-not $alive) { break }',
    '  Start-Sleep -Milliseconds 250',
    '}',
    'Start-Sleep -Milliseconds 400',
    startLine,
  ].join('; ');

  const b64 = Buffer.from(innerPs, 'utf16le').toString('base64');
  const cmdLine = `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${b64}`;
  const launchPs = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine}' }; Write-Output ("RC=" + $r.ReturnValue + ";PID=" + $r.ProcessId)`;

  const stdout = await new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', launchPs],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
      (err, out, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message));
          return;
        }
        resolve(out || '');
      },
    );
  });

  const match = String(stdout).match(/RC=(\d+);PID=(\d+)/);
  const rc = match ? Number(match[1]) : -1;
  const pid = match ? Number(match[2]) : 0;
  if (rc !== 0) {
    throw new Error(`启动独立重启进程失败 (RC=${rc})`);
  }
  return { ok: true, exePath, args, pid };
}

export async function enableDockAndRestart() {
  const patch = await patchAntigravityShortcuts();
  const restart = await restartAntigravityApp({ ensureDebugPort: true });
  return { ok: true, patch, restart };
}
