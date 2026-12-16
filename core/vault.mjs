import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const VAULT_PATH = join(homedir(), '.gemini', 'config', 'agy-accounts', 'vault.json');

const DEFAULT_VAULT = {
  version: 1,
  settings: {
    proxyMode: 'auto',
    customProxy: '',
    sortBy: 'default',
    autoSyncMinutes: 3,
  },
  accounts: [],
};

export function readVault() {
  try {
    if (!existsSync(VAULT_PATH)) {
      return structuredClone(DEFAULT_VAULT);
    }
    const raw = readFileSync(VAULT_PATH, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return {
      version: 1,
      settings: {
        ...DEFAULT_VAULT.settings,
        ...(parsed?.settings && typeof parsed.settings === 'object' ? parsed.settings : {}),
      },
      accounts: Array.isArray(parsed?.accounts) ? parsed.accounts : [],
    };
  } catch {
    return structuredClone(DEFAULT_VAULT);
  }
}

export function writeVault(vault) {
  mkdirSync(dirname(VAULT_PATH), { recursive: true });
  const tmp = `${VAULT_PATH}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(vault, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, VAULT_PATH);
  } finally {
    if (existsSync(tmp)) {
      try { unlinkSync(tmp); } catch {}
    }
  }
}

export function upsertAccount(data) {
  const vault = readVault();
  const emailNorm = String(data.email || '').trim().toLowerCase();
  if (!emailNorm) throw new Error('账号缺少 email');

  const now = Date.now();
  const idx = vault.accounts.findIndex((a) => String(a.email || '').trim().toLowerCase() === emailNorm);

  if (idx >= 0) {
    const prev = vault.accounts[idx];
    const next = {
      ...prev,
      email: data.email.trim(),
      name: data.name !== undefined && data.name !== '' ? data.name : prev.name,
      picture: data.picture !== undefined && data.picture !== '' ? data.picture : prev.picture,
      tier: data.tier !== undefined && data.tier !== '' ? data.tier : prev.tier,
      oauthClient: data.oauthClient || prev.oauthClient || '',
      accessToken: data.accessToken || prev.accessToken,
      refreshToken: data.refreshToken || prev.refreshToken,
      expiryIso: data.expiryIso || prev.expiryIso,
      expiryMs: data.expiryMs || prev.expiryMs,
      expiresIn: data.expiresIn || prev.expiresIn,
      quota: data.quota !== undefined && data.quota !== null ? data.quota : prev.quota,
      lastError: data.lastError !== undefined ? data.lastError : prev.lastError,
      updatedAt: now,
    };
    vault.accounts[idx] = next;
    writeVault(vault);
    return next;
  }

  const created = {
    id: randomUUID(),
    email: data.email.trim(),
    alias: '',
    name: data.name || '',
    picture: data.picture || '',
    tier: data.tier || '',
    oauthClient: data.oauthClient || '',
    accessToken: data.accessToken || '',
    refreshToken: data.refreshToken || '',
    expiryIso: data.expiryIso || '',
    expiryMs: data.expiryMs || 0,
    expiresIn: data.expiresIn || 3599,
    quota: data.quota || null,
    lastError: '',
    createdAt: now,
    updatedAt: now,
  };
  vault.accounts.push(created);
  writeVault(vault);
  return created;
}

export function updateAccount(id, patch) {
  const vault = readVault();
  const idx = vault.accounts.findIndex((a) => a.id === id);
  if (idx < 0) throw new Error('未找到指定账号');
  vault.accounts[idx] = {
    ...vault.accounts[idx],
    ...patch,
    updatedAt: Date.now(),
  };
  writeVault(vault);
  return vault.accounts[idx];
}

export function deleteAccount(id) {
  const vault = readVault();
  const before = vault.accounts.length;
  vault.accounts = vault.accounts.filter((a) => a.id !== id);
  if (vault.accounts.length !== before) {
    writeVault(vault);
    return true;
  }
  return false;
}

export function updateSettings(patch) {
  const vault = readVault();
  vault.settings = {
    ...vault.settings,
    ...(patch && typeof patch === 'object' ? patch : {}),
  };
  writeVault(vault);
  return vault.settings;
}

export function sanitizeAccount(acc, activeEmail = '') {
  const emailNorm = String(acc?.email || '').trim().toLowerCase();
  const activeNorm = String(activeEmail || '').trim().toLowerCase();
  return {
    id: acc.id,
    email: acc.email,
    alias: acc.alias || '',
    name: acc.name || '',
    picture: acc.picture || '',
    tier: acc.tier || '',
    isActive: Boolean(emailNorm && activeNorm && emailNorm === activeNorm),
    hasRefreshToken: Boolean(acc.refreshToken),
    quota: acc.quota || null,
    lastError: acc.lastError || '',
    createdAt: acc.createdAt || 0,
    updatedAt: acc.updatedAt || 0,
  };
}
