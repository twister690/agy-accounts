import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpRequest } from './proxy.mjs';

const REPO = 'twister690/agy-accounts';
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_CACHE_MS = 6 * 60 * 60_000;

const MANAGED_ITEMS = ['plugin.json', 'assets', 'core', 'sidecars', 'ui', 'README.md', 'LICENSE'];
const REQUIRED_FILES = [
  'plugin.json',
  'core/oauth.mjs',
  'core/switcher.mjs',
  'core/dock_injector.mjs',
  'core/proxy.mjs',
  'core/vault.mjs',
  'core/wincred.ps1',
  'core/updater.mjs',
  'sidecars/agy_accounts/server.mjs',
  'sidecars/agy_accounts/sidecar.json',
  'ui/app.html',
];

let checkingPromise = null;
let updating = false;

const updateState = {
  currentVersion: getLocalVersion(),
  latestVersion: '',
  releaseTag: '',
  releaseUrl: `https://github.com/${REPO}/releases`,
  downloadUrl: '',
  releaseNotes: '',
  hasUpdate: false,
  status: 'idle', // idle | checking | up-to-date | available | updating | updated | error
  checkedAt: 0,
  error: '',
};

export function getLocalVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return String(manifest?.version || '0.0.0').replace(/^v/i, '').trim();
  } catch {
    return '0.0.0';
  }
}

export function compareVersions(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[^\d]+/).filter(Boolean).slice(0, 3).map(Number);
  const pb = String(b || '').replace(/^v/i, '').split(/[^\d]+/).filter(Boolean).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function getUpdateState() {
  return {
    ...updateState,
    currentVersion: getLocalVersion(),
  };
}

export function isUpdateInProgress() {
  return updating;
}

async function fetchLatestReleaseMeta(proxyUrl, currentVersion) {
  const headers = {
    'User-Agent': `agy-accounts/${currentVersion || '1.0.0'}`,
    Accept: 'application/vnd.github+json',
  };

  let apiErr = '';
  try {
    const res = await httpRequest(`https://api.github.com/repos/${REPO}/releases/latest`, {
      method: 'GET',
      headers,
      proxyUrl,
      timeoutMs: 12_000,
    });
    if (res.ok && res.json?.tag_name) {
      const releaseTag = String(res.json.tag_name).trim();
      const latestVersion = releaseTag.replace(/^v/i, '');
      const assets = Array.isArray(res.json.assets) ? res.json.assets : [];
      const zipAsset = assets.find((a) => String(a?.name || '').toLowerCase().endsWith('.zip') && a?.browser_download_url);
      const downloadUrl = zipAsset
        ? String(zipAsset.browser_download_url)
        : `https://github.com/${REPO}/archive/refs/tags/${encodeURIComponent(releaseTag)}.zip`;
      const rawNotes = String(res.json.body || '').trim();
      return {
        latestVersion,
        releaseTag,
        releaseUrl: String(res.json.html_url || `https://github.com/${REPO}/releases`),
        downloadUrl,
        releaseNotes: rawNotes.length > 300 ? `${rawNotes.slice(0, 300)}…` : rawNotes,
      };
    }
    apiErr = res.json?.message || `GitHub API HTTP ${res.status}`;
  } catch (err) {
    apiErr = err?.message || '请求 GitHub API 失败';
  }

  // Fallback to raw plugin.json on main branch if API is rate-limited or unreachable
  try {
    const rawRes = await httpRequest(`https://raw.githubusercontent.com/${REPO}/main/plugin.json`, {
      method: 'GET',
      headers: { 'User-Agent': `agy-accounts/${currentVersion || '1.0.0'}` },
      proxyUrl,
      timeoutMs: 12_000,
    });
    if (rawRes.ok && rawRes.json?.version) {
      const latestVersion = String(rawRes.json.version).replace(/^v/i, '').trim();
      return {
        latestVersion,
        releaseTag: `v${latestVersion}`,
        releaseUrl: `https://github.com/${REPO}/releases`,
        downloadUrl: `https://github.com/${REPO}/archive/refs/heads/main.zip`,
        releaseNotes: '',
      };
    }
  } catch {}

  throw new Error(apiErr || '检查更新失败');
}

export async function checkForUpdates(proxyUrl = '', { force = false } = {}) {
  if (updating) return getUpdateState();
  if (checkingPromise) return checkingPromise;

  const current = getLocalVersion();
  updateState.currentVersion = current;
  if (!force && updateState.checkedAt > 0 && Date.now() - updateState.checkedAt < CHECK_CACHE_MS && updateState.status !== 'error') {
    return getUpdateState();
  }

  updateState.status = 'checking';
  updateState.error = '';

  checkingPromise = (async () => {
    try {
      const meta = await fetchLatestReleaseMeta(proxyUrl, current);
      const hasUpdate = compareVersions(meta.latestVersion, current) > 0;
      Object.assign(updateState, {
        currentVersion: current,
        latestVersion: meta.latestVersion,
        releaseTag: meta.releaseTag,
        releaseUrl: meta.releaseUrl,
        downloadUrl: meta.downloadUrl,
        releaseNotes: meta.releaseNotes,
        hasUpdate,
        status: hasUpdate ? 'available' : 'up-to-date',
        checkedAt: Date.now(),
        error: '',
      });
    } catch (err) {
      Object.assign(updateState, {
        currentVersion: current,
        status: 'error',
        checkedAt: Date.now(),
        error: err?.message || '检查更新失败',
      });
    } finally {
      checkingPromise = null;
    }
    return getUpdateState();
  })();

  return checkingPromise;
}

function expandZipArchive(zipPath, destDir) {
  const escZip = zipPath.replace(/'/g, "''");
  const escDest = destDir.replace(/'/g, "''");
  const psCmd = `Expand-Archive -LiteralPath '${escZip}' -DestinationPath '${escDest}' -Force`;
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
      (err, _stdout, stderr) => {
        if (err) rejectPromise(new Error(stderr?.trim() || err.message));
        else resolvePromise();
      },
    );
  });
}

function findPackageRoot(extractDir) {
  if (existsSync(join(extractDir, 'plugin.json'))) return extractDir;
  for (const entry of readdirSync(extractDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sub = join(extractDir, entry.name);
    if (existsSync(join(sub, 'plugin.json'))) return sub;
  }
  return '';
}

function collectManagedFiles(pkgRoot) {
  const relFiles = [];
  const walk = (absPath, relPath) => {
    const st = statSync(absPath);
    if (st.isFile()) {
      relFiles.push(relPath);
      return;
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(absPath, { withFileTypes: true })) {
        walk(join(absPath, entry.name), join(relPath, entry.name));
      }
    }
  };
  for (const item of MANAGED_ITEMS) {
    const abs = join(pkgRoot, item);
    if (existsSync(abs)) walk(abs, item);
  }
  return relFiles;
}

export async function applyPluginUpdate(proxyUrl = '') {
  if (updating) {
    throw new Error('正在更新中，请稍候');
  }
  if (existsSync(join(PLUGIN_ROOT, '.git'))) {
    throw new Error('当前目录为 Git 开发仓库，请手动 git pull 更新');
  }

  updating = true;
  let workDir = '';
  try {
    updateState.status = 'updating';
    updateState.error = '';

    const check = await checkForUpdates(proxyUrl, { force: true });
    if (check.status === 'error') {
      throw new Error(check.error || '检查更新失败');
    }
    if (!check.hasUpdate) {
      updateState.status = 'up-to-date';
      return {
        ok: true,
        updated: false,
        fromVersion: check.currentVersion,
        toVersion: check.currentVersion,
        update: getUpdateState(),
      };
    }

    const fromVersion = check.currentVersion;
    const tag = encodeURIComponent(check.releaseTag || `v${check.latestVersion}`);
    const urls = [...new Set([
      check.downloadUrl,
      `https://github.com/${REPO}/archive/refs/tags/${tag}.zip`,
      `https://github.com/${REPO}/archive/refs/heads/main.zip`,
    ].filter(Boolean))];

    let zipBuffer = null;
    let lastDlErr = '';
    for (const url of urls) {
      try {
        const res = await httpRequest(url, {
          method: 'GET',
          headers: { 'User-Agent': `agy-accounts/${fromVersion || '1.0.0'}` },
          proxyUrl,
          binary: true,
          maxRedirects: 5,
          timeoutMs: 45_000,
        });
        if (
          res.ok
          && Buffer.isBuffer(res.buffer)
          && res.buffer.length > 4096
          && res.buffer[0] === 0x50
          && res.buffer[1] === 0x4b
        ) {
          zipBuffer = res.buffer;
          break;
        }
        lastDlErr = `下载安装包无效 (HTTP ${res.status})`;
      } catch (err) {
        lastDlErr = err?.message || '下载安装包失败';
      }
    }
    if (!zipBuffer) {
      throw new Error(lastDlErr || '下载更新包失败');
    }

    workDir = mkdtempSync(join(dirname(PLUGIN_ROOT), '.agy-accounts-upd-'));
    const zipPath = join(workDir, 'release.zip');
    const extractDir = join(workDir, 'extract');
    const backupDir = join(workDir, 'backup');
    mkdirSync(extractDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(zipPath, zipBuffer);

    await expandZipArchive(zipPath, extractDir);
    const pkgRoot = findPackageRoot(extractDir);
    if (!pkgRoot) {
      throw new Error('更新包缺少 plugin.json');
    }

    const nextManifest = JSON.parse(readFileSync(join(pkgRoot, 'plugin.json'), 'utf8'));
    if (nextManifest?.name !== 'agy-accounts') {
      throw new Error('更新包插件标识不匹配');
    }
    for (const rel of REQUIRED_FILES) {
      const p = join(pkgRoot, ...rel.split('/'));
      if (!existsSync(p) || statSync(p).size <= 0) {
        throw new Error(`更新包不完整，缺少 ${rel}`);
      }
    }

    const relFiles = collectManagedFiles(pkgRoot);
    const backedUp = [];
    try {
      for (const rel of relFiles) {
        const liveFile = join(PLUGIN_ROOT, rel);
        if (existsSync(liveFile)) {
          const bakFile = join(backupDir, rel);
          mkdirSync(dirname(bakFile), { recursive: true });
          copyFileSync(liveFile, bakFile);
          backedUp.push(rel);
        }
      }
      for (const rel of relFiles) {
        const srcFile = join(pkgRoot, rel);
        const dstFile = join(PLUGIN_ROOT, rel);
        mkdirSync(dirname(dstFile), { recursive: true });
        copyFileSync(srcFile, dstFile);
      }
    } catch (writeErr) {
      for (const rel of backedUp) {
        try {
          const bakFile = join(backupDir, rel);
          const dstFile = join(PLUGIN_ROOT, rel);
          mkdirSync(dirname(dstFile), { recursive: true });
          copyFileSync(bakFile, dstFile);
        } catch {}
      }
      throw new Error(`写入更新文件失败（已回滚）: ${writeErr?.message || '未知错误'}`);
    }

    const toVersion = String(nextManifest.version || check.latestVersion).replace(/^v/i, '').trim();
    Object.assign(updateState, {
      currentVersion: toVersion,
      latestVersion: toVersion,
      hasUpdate: false,
      status: 'updated',
      checkedAt: Date.now(),
      error: '',
    });

    return {
      ok: true,
      updated: true,
      fromVersion,
      toVersion,
      update: getUpdateState(),
    };
  } catch (err) {
    Object.assign(updateState, {
      status: 'error',
      error: err?.message || '更新失败',
    });
    throw err;
  } finally {
    if (workDir) {
      try { rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
    updating = false;
  }
}
