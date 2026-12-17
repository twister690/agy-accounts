import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_PORT_FILE =
  process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
    : process.platform === 'win32'
      ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort');

const TICK_INTERVAL_MS = 2500;
const BINDING_NAME = '__agyAccountsAction';

function buildInjectedScript(owner) {
  const fn = (ownerTs, bindingName) => {
    if (globalThis.__agyAccountsDock && globalThis.__agyAccountsDock.owner > ownerTs) {
      return 'superseded';
    }
    if (globalThis.__agyAccountsDock?.dispose) {
      try { globalThis.__agyAccountsDock.dispose(); } catch {}
    }

    const HOST_ID = 'agy-accounts-dock-host';
    const POPOVER_ID = 'agy-accounts-popover-host';

    const state = {
      data: null,
      open: false,
      busySwitchId: '',
      busyRefresh: false,
      toast: null,
      toastTimer: null,
    };

    // Inherit Antigravity's live CSS custom properties directly through Shadow DOM
    // (--background, --foreground, --secondary, --border, --sidebar).
    // Do NOT put `all: initial` on :host so host custom properties cascade cleanly
    // and instantaneously sync when the user switches Dark / Light / System themes.
    const CSS = `
      :host {
        display: block;
        width: 100%;
        box-sizing: border-box;
        font-family: "Google Sans Flex", "Google Sans", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
        -webkit-font-smoothing: antialiased;
        user-select: none;
        --aa-surface: color-mix(in srgb, var(--foreground, #fff) 3.5%, var(--background, #191919));
        --aa-hover: var(--secondary, color-mix(in srgb, var(--foreground, #fff) 7.5%, transparent));
        --aa-row-hover: color-mix(in srgb, var(--foreground, #fff) 4.5%, transparent);
        --aa-border: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
        --aa-divider: color-mix(in srgb, var(--foreground, #fff) 6.5%, transparent);
        --aa-text: var(--foreground, #ffffff);
        --aa-text-2: color-mix(in srgb, var(--foreground, #fff) 66%, transparent);
        --aa-text-3: color-mix(in srgb, var(--foreground, #fff) 48%, transparent);
        --aa-ring-track: color-mix(in srgb, var(--foreground, #fff) 18%, transparent);
        --aa-ok: #4ea84e;
        --aa-warn: #d4940a;
        --aa-low: #e5534b;
      }
      *, *::before, *::after { box-sizing: border-box; }
      button {
        font: inherit;
        color: inherit;
        cursor: pointer;
        border: 0;
        background: transparent;
        padding: 0;
      }
      button:disabled { opacity: 0.5; cursor: default; }

      /* Seamless borderless trigger row matching native Settings button */
      .dock-wrap {
        padding: 0 0 2px;
        width: 100%;
      }
      .trigger {
        width: 100%;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 8px 6px 10px;
        border-radius: 8px;
        border: none;
        background: transparent;
        color: var(--aa-text);
        text-align: left;
        transition: background 0.14s ease;
      }
      .trigger:hover,
      .trigger[aria-expanded="true"] {
        background: var(--aa-hover);
      }
      .avatar {
        width: 26px;
        height: 26px;
        border-radius: 999px;
        flex: none;
        object-fit: cover;
        background: color-mix(in srgb, var(--foreground, #fff) 14%, var(--background, #191919));
        color: var(--aa-text);
        display: grid;
        place-items: center;
        font-size: 10px;
        font-weight: 600;
        letter-spacing: -0.02em;
        line-height: 1;
      }
      .avatar-sm {
        width: 20px;
        height: 20px;
        font-size: 8.5px;
      }
      .meta {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 0.5px;
      }
      .name-row {
        display: flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
      }
      .name {
        font-size: 13px;
        font-weight: 500;
        line-height: 1.28;
        color: var(--aa-text);
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .email {
        font-size: 11px;
        line-height: 1.25;
        color: var(--aa-text-3);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .chev {
        width: 13px;
        height: 13px;
        flex: none;
        color: var(--aa-text-3);
        opacity: 0.7;
        transition: color 0.14s ease, opacity 0.14s ease;
      }
      .mini-rings {
        display: grid;
        grid-template-columns: repeat(2, 11px);
        grid-template-rows: repeat(2, 11px);
        gap: 3px 4px;
        flex: none;
        align-items: center;
        justify-items: center;
      }
      .trigger:hover .chev,
      .trigger[aria-expanded="true"] .chev {
        color: var(--aa-text-2);
        opacity: 1;
      }

      /* Native minimalist floating popover */
      .pop {
        position: fixed;
        z-index: 2147483000;
        pointer-events: auto;
        width: 276px;
        max-width: calc(100vw - 16px);
        border-radius: 12px;
        border: 1px solid var(--aa-border);
        background: var(--aa-surface);
        color: var(--aa-text);
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28), 0 2px 8px rgba(0, 0, 0, 0.12);
        backdrop-filter: blur(18px);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        animation: popIn 0.12s ease-out;
      }
      @keyframes popIn {
        from { opacity: 0; transform: translateY(4px) scale(0.988); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      .pop-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 9px 7px 10px;
        border-bottom: 1px solid var(--aa-divider);
      }
      .pop-title {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 12.5px;
        font-weight: 600;
        color: var(--aa-text);
      }
      .count {
        font-size: 11px;
        font-weight: 500;
        color: var(--aa-text-3);
        font-variant-numeric: tabular-nums;
      }
      .head-btns {
        display: flex;
        align-items: center;
        gap: 2px;
      }
      .ghost-btn {
        width: 26px;
        height: 26px;
        border-radius: 6px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--aa-text-2);
        transition: background 0.12s ease, color 0.12s ease;
      }
      .ghost-btn:hover:not(:disabled) {
        background: var(--aa-hover);
        color: var(--aa-text);
      }
      .ico { width: 14px; height: 14px; flex: none; }
      .spin { animation: spin 0.8s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }

      .toast {
        padding: 7px 12px;
        font-size: 11.5px;
        line-height: 1.4;
        border-bottom: 1px solid var(--aa-divider);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
        color: var(--aa-text-2);
      }
      .toast.warn { color: var(--aa-warn); }
      .toast.err { color: var(--aa-low); }
      .toast-msg { min-width: 0; flex: 1; word-break: break-word; }
      .upd-bar {
        padding: 6px 10px;
        font-size: 11px;
        line-height: 1.3;
        border-bottom: 1px solid var(--aa-divider);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: color-mix(in srgb, #4285f4 12%, transparent);
        color: color-mix(in srgb, #4285f4 88%, var(--foreground, #fff));
      }

      .list {
        max-height: min(520px, calc(100vh - 96px));
        overflow-y: auto;
        scrollbar-width: none;
      }
      .list::-webkit-scrollbar { display: none; width: 0; height: 0; }

      .row {
        padding: 7px 9px;
        display: flex;
        flex-direction: column;
        gap: 5px;
        transition: background 0.12s ease;
      }
      .row + .row {
        border-top: 1px solid var(--aa-divider);
      }
      .row:hover {
        background: var(--aa-row-hover);
      }
      .row-head {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .row-id {
        min-width: 0;
        flex: 1;
        display: flex;
        align-items: center;
        gap: 5px;
      }
      .r-name {
        font-size: 12.5px;
        font-weight: 600;
        color: var(--aa-text);
        white-space: nowrap;
        flex: 0 1 auto;
        max-width: 78px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tier-tag {
        font-size: 9.5px;
        font-weight: 500;
        line-height: 15px;
        color: var(--aa-text-3);
        white-space: nowrap;
        flex: none;
      }
      .tier-tag.paid {
        height: 15px;
        padding: 0 5px;
        border-radius: 4px;
        display: inline-flex;
        align-items: center;
        font-weight: 600;
        letter-spacing: 0.01em;
        background: color-mix(in srgb, #4285f4 16%, transparent);
        color: color-mix(in srgb, #4285f4 86%, var(--foreground, #fff));
      }
      .r-email {
        font-size: 11px;
        color: var(--aa-text-3);
        min-width: 0;
        flex: 1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .switch-btn {
        height: 21px;
        padding: 0 7px;
        border-radius: 5px;
        font-size: 11px;
        font-weight: 500;
        flex: none;
        background: var(--aa-hover);
        color: var(--aa-text);
        transition: background 0.12s ease, opacity 0.12s ease;
      }
      .switch-btn:hover:not(:disabled) {
        background: color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
      }
      .active-check {
        width: 21px;
        height: 21px;
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--aa-ok);
      }

      /* Compact 2-column Image 2 SVG ring quota grid */
      .qcols {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        column-gap: 0;
      }
      .qcol {
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2.5px;
      }
      .qcol:first-child {
        padding-right: 8px;
      }
      .qcol + .qcol {
        border-left: 1px solid var(--aa-divider);
        padding-left: 8px;
      }
      .qcol-title {
        font-size: 10.5px;
        line-height: 1.2;
        color: var(--aa-text-3);
        margin-bottom: 1px;
      }
      .qrow {
        display: grid;
        grid-template-columns: 18px 32px 13px minmax(0, 1fr);
        align-items: center;
        column-gap: 4px;
        font-size: 11px;
        line-height: 1.3;
        font-variant-numeric: tabular-nums;
      }
      .q-win {
        color: var(--aa-text-2);
        white-space: nowrap;
      }
      .q-pct {
        color: var(--aa-text);
        font-weight: 500;
        text-align: right;
        white-space: nowrap;
      }
      .q-ring {
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .ring {
        position: relative;
        display: inline-block;
        width: var(--sz, 12px);
        height: var(--sz, 12px);
        border-radius: 50%;
        flex: none;
        background: var(--aa-ring-track);
        -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - var(--sw, 2.2px) - 0.5px), #000 calc(100% - var(--sw, 2.2px)));
        mask: radial-gradient(farthest-side, transparent calc(100% - var(--sw, 2.2px) - 0.5px), #000 calc(100% - var(--sw, 2.2px)));
      }
      .ring-fill {
        position: absolute;
        inset: 0;
        border-radius: 50%;
      }
      .ring-gemini .ring-fill {
        background: conic-gradient(
          from 0deg,
          #EA4335 0deg,
          #9B51E0 45deg,
          #4285F4 90deg,
          #2DA8D8 135deg,
          #34A853 180deg,
          #9CC82E 225deg,
          #FBBC05 270deg,
          #F57C20 315deg,
          #EA4335 360deg
        );
      }
      .ring-claude .ring-fill {
        background: #D97757;
      }
      .q-reset {
        color: var(--aa-text-2);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .err-line {
        font-size: 11px;
        color: var(--aa-low);
        word-break: break-word;
      }
      .empty {
        padding: 22px 14px;
        text-align: center;
        color: var(--aa-text-2);
        font-size: 12px;
      }
    `;

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      }[c]));
    }

    function shortTier(tier) {
      if (!tier) return '';
      if (/ultra/i.test(tier)) return 'Ultra';
      if (/plus/i.test(tier)) return 'Plus';
      if (/pro/i.test(tier)) return 'Pro';
      if (/free/i.test(tier)) return 'Free';
      return tier;
    }

    function tierBadgeHtml(tier) {
      const label = shortTier(tier);
      if (!label) return '';
      const isPaid = /^(Pro|Plus|Ultra)$/i.test(label);
      return `<span class="tier-tag${isPaid ? ' paid' : ''}">${esc(label)}</span>`;
    }

    function makeRing(pct, brand = 'gemini', opts = {}) {
      const size = Number(opts.size) || 12;
      const stroke = Number(opts.stroke) || 2.2;
      const brandClass = brand === 'claude' ? 'ring-claude' : 'ring-gemini';
      const titleAttr = opts.title ? ` title="${esc(opts.title)}"` : '';
      const styleAttr = ` style="--sz:${size}px;--sw:${stroke}px"`;
      const clamped = typeof pct === 'number' ? Math.max(0, Math.min(100, pct)) : 0;
      if (typeof pct !== 'number' || clamped <= 0) {
        return `<span class="ring ${brandClass}"${styleAttr}${titleAttr}></span>`;
      }
      let fillStyle = '';
      if (clamped < 99.9) {
        const deg = (clamped * 3.6).toFixed(1);
        const edge = Math.min(360, clamped * 3.6 + 0.5).toFixed(1);
        const mask = `conic-gradient(#000 0deg ${deg}deg, transparent ${edge}deg 360deg)`;
        fillStyle = ` style="-webkit-mask:${mask};mask:${mask}"`;
      }
      return `<span class="ring ${brandClass}"${styleAttr}${titleAttr}><span class="ring-fill"${fillStyle}></span></span>`;
    }

    function fmtPct(bucket) {
      return bucket && typeof bucket.remainingPct === 'number'
        ? `${Math.round(bucket.remainingPct)}%`
        : '--';
    }

    function fmtCompactCountdown(iso) {
      if (!iso) return '--';
      const t = Date.parse(iso);
      if (!Number.isFinite(t)) return '--';
      const diff = Math.floor((t - Date.now()) / 1000);
      if (diff <= 0) return '即将';
      const d = Math.floor(diff / 86400);
      const h = Math.floor((diff % 86400) / 3600);
      const m = Math.floor((diff % 3600) / 60);
      if (d > 0) return `${d}d ${h}h`;
      if (h > 0) return `${h}h ${m}m`;
      return `${Math.max(1, m)}m`;
    }

    function initialsOf(acc) {
      const s = String(acc?.alias || acc?.name || acc?.email || '?').trim();
      if (/^[\u4e00-\u9fa5]{2,}$/.test(s)) return s.slice(-2);
      const parts = s.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return s.slice(0, 2).toUpperCase();
    }

    function avatarHtml(acc, small = false) {
      const cls = small ? 'avatar avatar-sm' : 'avatar';
      if (acc?.picture) {
        return `<img class="${cls}" src="${esc(acc.picture)}" alt="" referrerpolicy="no-referrer" />`;
      }
      return `<div class="${cls}">${esc(initialsOf(acc))}</div>`;
    }

    function sendAction(payload) {
      try {
        if (typeof globalThis[bindingName] === 'function') {
          globalThis[bindingName](JSON.stringify(payload));
        }
      } catch {}
    }

    function findSettingsAnchor() {
      const candidates = [...document.querySelectorAll('button, a, [role="button"]')];
      const settingsBtn = candidates.find((el) => {
        const text = (el.textContent || '').trim();
        if (text !== '设置' && text !== 'Settings') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.left < 280 && r.bottom > window.innerHeight - 120;
      });
      if (!settingsBtn) return null;
      let target = settingsBtn;
      const p = settingsBtn.parentElement;
      if (p && p.children.length === 1 && p.parentElement) {
        target = p;
      }
      return { parent: target.parentElement, before: target };
    }

    function ensureTriggerHost() {
      const anchor = findSettingsAnchor();
      if (!anchor || !anchor.parent) return null;

      let host = document.getElementById(HOST_ID);
      if (!host) {
        host = document.createElement('div');
        host.id = HOST_ID;
        host.setAttribute('data-agy-accounts-dock', '1');
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = `<style>${CSS}</style><div class="dock-wrap" id="wrap"></div>`;
      }
      if (host.parentElement !== anchor.parent || host.nextElementSibling !== anchor.before) {
        anchor.parent.insertBefore(host, anchor.before);
      }
      return host;
    }

    function ensurePopoverHost() {
      let pop = document.getElementById(POPOVER_ID);
      if (!pop) {
        pop = document.createElement('div');
        pop.id = POPOVER_ID;
        pop.setAttribute('data-agy-accounts-popover', '1');
        pop.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
        const sr = pop.attachShadow({ mode: 'open' });
        sr.innerHTML = `<style>${CSS}</style><div id="pop-root"></div>`;
        document.body.appendChild(pop);
      }
      return pop;
    }

    function positionPopover(triggerHost, popEl) {
      const trigRect = triggerHost.getBoundingClientRect();
      const left = Math.max(8, Math.min(window.innerWidth - 284, trigRect.left));
      const bottom = Math.max(8, window.innerHeight - trigRect.top + 6);
      popEl.style.left = `${Math.round(left)}px`;
      popEl.style.bottom = `${Math.round(bottom)}px`;
    }

    function renderRingRow(winLabel, bucket, brand = 'gemini') {
      const pct = bucket && typeof bucket.remainingPct === 'number' ? bucket.remainingPct : null;
      const isIdle = pct !== null && pct >= 100 && !bucket?.description;
      const resetText = isIdle ? '--' : fmtCompactCountdown(bucket?.resetTime);
      return `
        <div class="qrow">
          <span class="q-win">${winLabel}</span>
          <span class="q-pct">${fmtPct(bucket)}</span>
          <span class="q-ring">${makeRing(pct, brand, { size: 12, stroke: 2.2 })}</span>
          <span class="q-reset">${esc(resetText)}</span>
        </div>`;
    }

    function renderTrigger() {
      const host = ensureTriggerHost();
      if (!host) return false;
      const wrap = host.shadowRoot.getElementById('wrap');
      const accounts = state.data?.accounts || [];
      const active = accounts.find((a) => a.isActive) || accounts[0] || null;
      const name = active ? (active.alias || active.name || active.email.split('@')[0]) : '未登录账号';
      const email = active ? active.email : '点击查看额度与切换';
      const g5 = active?.quota?.gemini?.h5;
      const gw = active?.quota?.gemini?.weekly;
      const c5 = active?.quota?.claude?.h5;
      const cw = active?.quota?.claude?.weekly;
      const miniRingsHtml = active ? `
        <div class="mini-rings">
          ${makeRing(g5?.remainingPct ?? null, 'gemini', { size: 11, stroke: 2.1, title: `Gemini 5h: ${fmtPct(g5)}` })}
          ${makeRing(c5?.remainingPct ?? null, 'claude', { size: 11, stroke: 2.1, title: `Claude 5h: ${fmtPct(c5)}` })}
          ${makeRing(gw?.remainingPct ?? null, 'gemini', { size: 11, stroke: 2.1, title: `Gemini 周: ${fmtPct(gw)}` })}
          ${makeRing(cw?.remainingPct ?? null, 'claude', { size: 11, stroke: 2.1, title: `Claude 周: ${fmtPct(cw)}` })}
        </div>` : '';

      wrap.innerHTML = `
        <button type="button" class="trigger" aria-expanded="${state.open ? 'true' : 'false'}" title="点击查看全部账号额度并切换">
          ${avatarHtml(active, false)}
          <div class="meta">
            <div class="name-row">
              <span class="name">${esc(name)}</span>
              ${tierBadgeHtml(active?.tier)}
            </div>
            <div class="email">${esc(email)}</div>
          </div>
          ${miniRingsHtml}
          <svg class="chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="5 6.5 8 3.5 11 6.5"/>
            <polyline points="5 9.5 8 12.5 11 9.5"/>
          </svg>
        </button>`;

      wrap.querySelector('.trigger').onclick = (e) => {
        e.stopPropagation();
        state.open = !state.open;
        renderTrigger();
        renderPopover();
        if (state.open) sendAction({ type: 'open' });
      };
      return true;
    }

    function renderPopover() {
      const popHost = ensurePopoverHost();
      const root = popHost.shadowRoot.getElementById('pop-root');
      if (!state.open) {
        root.innerHTML = '';
        return;
      }

      const trigHost = document.getElementById(HOST_ID);
      const accounts = [...(state.data?.accounts || [])].sort(
        (a, b) => Number(b.isActive) - Number(a.isActive) || (a.createdAt - b.createdAt),
      );

      const toastHtml = state.toast
        ? `<div class="toast${state.toast.kind === 'warn' ? ' warn' : state.toast.kind === 'err' ? ' err' : ''}">
             <span class="toast-msg">${esc(state.toast.text)}</span>
             ${state.toast.needsRestart ? `<button type="button" class="switch-btn" data-act="restart">重启</button>` : ''}
           </div>`
        : '';
      const upd = state.data?.update;
      const updHtml = upd?.hasUpdate && upd?.latestVersion
        ? `<div class="upd-bar">
             <span>发现新版本 v${esc(upd.latestVersion)}</span>
             <button type="button" class="switch-btn" data-act="apply-update">更新</button>
           </div>`
        : '';

      const listHtml = accounts.length === 0
        ? `<div class="empty">暂无账号，点击右上角 + 添加</div>`
        : accounts.map((acc) => {
            const display = acc.alias || acc.name || acc.email.split('@')[0];
            const isBusy = state.busySwitchId === acc.id;
            const q = acc.quota || {};
            return `
              <div class="row">
                <div class="row-head">
                  ${avatarHtml(acc, true)}
                  <div class="row-id">
                    <span class="r-name">${esc(display)}</span>
                    ${tierBadgeHtml(acc.tier)}
                    <span class="r-email" title="${esc(acc.email)}">${esc(acc.email)}</span>
                  </div>
                  ${acc.isActive
                    ? `<span class="active-check" title="当前使用中">
                         <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 8.5 6.5 12 13 4.5"/></svg>
                       </span>`
                    : `<button type="button" class="switch-btn" data-switch="${esc(acc.id)}" ${state.busySwitchId ? 'disabled' : ''}>${isBusy ? '切换中' : '切换'}</button>`
                  }
                </div>
                <div class="qcols">
                  <div class="qcol">
                    <div class="qcol-title">Gemini</div>
                    ${renderRingRow('5h', q.gemini?.h5, 'gemini')}
                    ${renderRingRow('周', q.gemini?.weekly, 'gemini')}
                  </div>
                  <div class="qcol">
                    <div class="qcol-title">Claude</div>
                    ${renderRingRow('5h', q.claude?.h5, 'claude')}
                    ${renderRingRow('周', q.claude?.weekly, 'claude')}
                  </div>
                </div>
                ${acc.lastError ? `<div class="err-line">${esc(acc.lastError)}</div>` : ''}
              </div>`;
          }).join('');

      root.innerHTML = `
        <div class="pop" id="pop-box">
          <div class="pop-head">
            <div class="pop-title">账号额度 <span class="count">${accounts.length}</span></div>
            <div class="head-btns">
              <button type="button" class="ghost-btn" data-act="refresh" title="刷新全部" ${state.busyRefresh ? 'disabled' : ''}>
                <svg class="ico${state.busyRefresh ? ' spin' : ''}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
                  <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6"/><polyline points="13.5 2.5 13.5 5.2 10.8 5.2"/>
                </svg>
              </button>
              <button type="button" class="ghost-btn" data-act="oauth" title="添加 Google 账号">
                <svg class="ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
                  <line x1="8" y1="3" x2="8" y2="13"/><line x1="3" y1="8" x2="13" y2="8"/>
                </svg>
              </button>
            </div>
          </div>
          ${updHtml}
          ${toastHtml}
          <div class="list">${listHtml}</div>
        </div>`;

      const popBox = root.querySelector('#pop-box');
      if (trigHost && popBox) positionPopover(trigHost, popBox);

      root.querySelector('[data-act="refresh"]').onclick = (e) => {
        e.stopPropagation();
        state.busyRefresh = true;
        renderPopover();
        sendAction({ type: 'refresh' });
      };
      root.querySelector('[data-act="oauth"]').onclick = (e) => {
        e.stopPropagation();
        setToast('已拉起浏览器，请完成 Google 授权…', 'info', false, 15000);
        sendAction({ type: 'oauth_start' });
      };
      const restartBtn = root.querySelector('[data-act="restart"]');
      if (restartBtn) {
        restartBtn.onclick = (e) => {
          e.stopPropagation();
          restartBtn.disabled = true;
          restartBtn.textContent = '重启中';
          sendAction({ type: 'restart_app' });
        };
      }
      const updBtn = root.querySelector('[data-act="apply-update"]');
      if (updBtn) {
        updBtn.onclick = (e) => {
          e.stopPropagation();
          updBtn.disabled = true;
          updBtn.textContent = '更新中…';
          setToast('正在下载并安装更新…', 'info', false, 30000);
          sendAction({ type: 'apply_update' });
        };
      }
      root.querySelectorAll('[data-switch]').forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const id = btn.getAttribute('data-switch');
          const targetAcc = (state.data?.accounts || []).find((a) => a.id === id);
          const targetLabel = targetAcc ? (targetAcc.alias || targetAcc.name || targetAcc.email) : '目标账号';
          state.busySwitchId = id;
          setToast(`正在切换至 ${targetLabel}…`, 'info', false, 20000);
          armPostSwitchDismiss(20000);
          sendAction({ type: 'switch', id });
        };
      });
    }

    function setToast(text, kind = 'info', needsRestart = false, autoHideMs = 4500) {
      if (state.toastTimer) {
        clearTimeout(state.toastTimer);
        state.toastTimer = null;
      }
      state.toast = text ? { text, kind, needsRestart } : null;
      if (state.toast && !needsRestart && autoHideMs > 0) {
        state.toastTimer = setTimeout(() => {
          state.toast = null;
          if (state.open) renderPopover();
        }, autoHideMs);
      }
      if (state.open) renderPopover();
    }

    const onDocClick = (e) => {
      if (!state.open) return;
      const trig = document.getElementById(HOST_ID);
      const pop = document.getElementById(POPOVER_ID);
      const path = e.composedPath ? e.composedPath() : [];
      if ((trig && path.includes(trig)) || (pop && path.includes(pop))) return;
      state.open = false;
      renderTrigger();
      renderPopover();
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && state.open) {
        state.open = false;
        renderTrigger();
        renderPopover();
      }
    };

    const onResize = () => {
      if (state.open) {
        const trig = document.getElementById(HOST_ID);
        const popBox = document.getElementById(POPOVER_ID)?.shadowRoot?.querySelector('#pop-box');
        if (trig && popBox) positionPopover(trig, popBox);
      }
    };

    document.addEventListener('click', onDocClick, true);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);

    function nudgeHostUiRefresh() {
      try {
        window.dispatchEvent(new Event('focus'));
        const rootEl = document.getElementById('root') || document.body?.firstElementChild;
        const fk = rootEl ? Object.keys(rootEl).find((k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')) : null;
        if (!fk) return;
        const q = [rootEl[fk]];
        const seen = new Set();
        let steps = 0;
        while (q.length && steps++ < 6000) {
          const f = q.pop();
          if (!f || seen.has(f)) continue;
          seen.add(f);
          const val = f.memoizedProps?.value;
          if (val && typeof val === 'object' && typeof val.refreshModels === 'function') {
            try { val.refreshModels(); } catch {}
            break;
          }
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }
      } catch {}
    }

    const ONBOARDING_MARKERS = [
      '开始前的最后几项说明',
      '帮助我们改进 Antigravity',
      'Google Antigravity 服务条款',
      'Help us improve Antigravity',
      'A few final things',
    ];
    let dismissObserver = null;
    let dismissInterval = null;
    let dismissDeadline = 0;
    let lastDismissClickAt = 0;

    function stopPostSwitchDismiss() {
      if (dismissObserver) {
        try { dismissObserver.disconnect(); } catch {}
        dismissObserver = null;
      }
      if (dismissInterval) {
        clearInterval(dismissInterval);
        dismissInterval = null;
      }
      dismissDeadline = 0;
    }

    function findOnboardingModalAndButton() {
      const buttons = document.querySelectorAll('button');
      for (const btn of buttons) {
        if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
        const label = (btn.textContent || '').trim();
        if (label !== '继续' && label !== 'Continue') continue;
        if (btn.offsetParent === null) continue;
        let container = btn.closest('[role="dialog"], [aria-modal="true"]');
        if (!container) {
          let cur = btn.parentElement;
          for (let depth = 0; cur && depth < 6; depth += 1) {
            const txt = cur.textContent || '';
            if (ONBOARDING_MARKERS.some((m) => txt.includes(m))) {
              container = cur;
              break;
            }
            cur = cur.parentElement;
          }
        }
        if (!container) continue;
        const modalText = container.textContent || '';
        if (ONBOARDING_MARKERS.some((m) => modalText.includes(m))) {
          return { container, btn };
        }
      }
      return null;
    }

    function tryDismissOnboardingModal() {
      const match = findOnboardingModalAndButton();
      if (!match) return false;
      if (Date.now() - lastDismissClickAt < 800) return false;
      lastDismissClickAt = Date.now();
      const { container, btn } = match;
      try {
        container.style.opacity = '0';
        container.style.pointerEvents = 'none';
        if (container.parentElement && getComputedStyle(container.parentElement).position === 'fixed') {
          container.parentElement.style.opacity = '0';
          container.parentElement.style.pointerEvents = 'none';
        }
      } catch {}
      try {
        btn.click();
      } catch {}
      stopPostSwitchDismiss();
      return true;
    }

    function armPostSwitchDismiss(durationMs = 20000) {
      const ms = Math.max(1000, Number(durationMs) || 20000);
      dismissDeadline = Math.max(dismissDeadline, Date.now() + ms);
      if (tryDismissOnboardingModal()) return true;
      const rootNode = document.body || document.documentElement;
      if (!dismissObserver && rootNode && typeof MutationObserver !== 'undefined') {
        dismissObserver = new MutationObserver(() => {
          if (Date.now() > dismissDeadline) {
            stopPostSwitchDismiss();
            return;
          }
          tryDismissOnboardingModal();
        });
        dismissObserver.observe(rootNode, { childList: true, subtree: true });
      }
      if (!dismissInterval) {
        dismissInterval = setInterval(() => {
          if (Date.now() > dismissDeadline) {
            stopPostSwitchDismiss();
            return;
          }
          tryDismissOnboardingModal();
        }, 250);
      }
      return true;
    }

    globalThis.__agyAccountsDock = {
      owner: ownerTs,
      applyState(nextData, toast = null) {
        const prevEmail = state.data?.activeEmail || '';
        state.data = nextData;
        if (toast !== null || !state.busySwitchId || nextData?.activeEmail !== prevEmail) {
          state.busySwitchId = '';
        }
        state.busyRefresh = false;
        if (toast) {
          setToast(toast.text, toast.kind || 'info', Boolean(toast.needsRestart), toast.needsRestart ? 0 : 4500);
          if (toast.hostRefresh) {
            nudgeHostUiRefresh();
            armPostSwitchDismiss(20000);
          }
        }
        renderTrigger();
        if (state.open) renderPopover();
      },
      armPostSwitchDismiss,
      setBusy(patch = {}) {
        if (patch.busyRefresh !== undefined) state.busyRefresh = Boolean(patch.busyRefresh);
        if (patch.busySwitchId !== undefined) state.busySwitchId = String(patch.busySwitchId || '');
        if (patch.toast) {
          setToast(patch.toast.text, patch.toast.kind || 'info', Boolean(patch.toast.needsRestart), patch.toast.needsRestart ? 0 : 5000);
        }
        if (state.open) renderPopover();
      },
      ensureMounted() {
        const host = ensureTriggerHost();
        if (!host) return false;
        if (!host.shadowRoot.getElementById('wrap')?.firstElementChild) {
          return renderTrigger();
        }
        return true;
      },
      dispose() {
        stopPostSwitchDismiss();
        document.removeEventListener('click', onDocClick, true);
        document.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('resize', onResize);
        if (state.toastTimer) clearTimeout(state.toastTimer);
        document.getElementById(HOST_ID)?.remove();
        document.getElementById(POPOVER_ID)?.remove();
      },
    };

    renderTrigger();
    return 'mounted';
  };

  return `(${fn.toString()})(${owner}, ${JSON.stringify(BINDING_NAME)})`;
}

export function startDockInjector({ getState, onAction, portFile = DEFAULT_PORT_FILE } = {}) {
  const owner = Date.now();
  let stopped = false;
  let busy = false;
  let cdpStatus = 'waiting_cdp';
  let timer = null;
  let ws = null;
  let currentDebuggerUrl = '';
  let lastSig = '';
  let pendingId = 1;
  const pending = new Map();

  const closeSocket = () => {
    for (const [, entry] of pending) {
      try { entry.reject(new Error('socket closed')); } catch {}
    }
    pending.clear();
    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }
    currentDebuggerUrl = '';
    lastSig = '';
  };

  const cdpCall = (method, params = {}, timeoutMs = 6000) => {
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error('CDP not connected'));
    const id = pendingId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (val) => { clearTimeout(t); resolve(val); },
        reject: (err) => { clearTimeout(t); reject(err); },
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(t);
        pending.delete(id);
        reject(err);
      }
    });
  };

  const evalJs = async (expression) => {
    const res = await cdpCall('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: false,
    });
    return res?.result?.value;
  };

  const connectTarget = async (debuggerUrl) => {
    closeSocket();
    const socket = new WebSocket(debuggerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS connect timeout')), 5000);
      socket.onopen = () => { clearTimeout(t); resolve(); };
      socket.onerror = (e) => { clearTimeout(t); reject(e?.error || new Error('WS error')); };
    });

    socket.onmessage = (ev) => {
      let msg = null;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
        let payload = null;
        try { payload = JSON.parse(msg.params.payload || '{}'); } catch { return; }
        void handleAction(payload);
      }
    };

    socket.onclose = () => {
      if (ws === socket) closeSocket();
    };

    ws = socket;
    currentDebuggerUrl = debuggerUrl;
    await cdpCall('Runtime.enable');
    await cdpCall('Runtime.addBinding', { name: BINDING_NAME });
  };

  const pushState = async (overrideState = null, toast = null) => {
    if (stopped || !ws || ws.readyState !== 1) return false;
    try {
      const data = overrideState || await getState();
      if (!data) return false;
      const sig = JSON.stringify({
        activeEmail: data.activeEmail,
        accounts: (data.accounts || []).map((a) => ({
          id: a.id,
          alias: a.alias,
          tier: a.tier,
          isActive: a.isActive,
          lastError: a.lastError,
          g5: a.quota?.gemini?.h5?.remainingPct,
          gw: a.quota?.gemini?.weekly?.remainingPct,
          c5: a.quota?.claude?.h5?.remainingPct,
          cw: a.quota?.claude?.weekly?.remainingPct,
        })),
      });
      if (!toast && sig === lastSig) return true;
      lastSig = sig;
      const payload = JSON.stringify(data);
      const toastJson = toast ? JSON.stringify(toast) : 'null';
      await evalJs(`globalThis.__agyAccountsDock?.applyState(${payload}, ${toastJson})`);
      return true;
    } catch {
      return false;
    }
  };

  const handleAction = async (payload) => {
    if (!onAction || !payload?.type) return;
    try {
      const res = await onAction(payload);
      if (res?.state) {
        await pushState(res.state, res.toast || null);
      } else if (res?.toast) {
        await evalJs(`globalThis.__agyAccountsDock?.setBusy(${JSON.stringify({ toast: res.toast })})`);
      }
    } catch (err) {
      try {
        await evalJs(`globalThis.__agyAccountsDock?.setBusy(${JSON.stringify({
          busyRefresh: false,
          busySwitchId: '',
          toast: { text: err?.message || '操作失败', kind: 'err' },
        })})`);
      } catch {}
    }
  };

  const findTarget = async () => {
    if (!existsSync(portFile)) return null;
    const raw = readFileSync(portFile, 'utf8').trim();
    const port = Number(raw.split(/\r?\n/)[0]);
    if (!Number.isInteger(port) || port <= 0) return null;

    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal });
      if (!res.ok) return null;
      const list = await res.json();
      if (!Array.isArray(list)) return null;
      return (
        list.find((item) => item.type === 'page' && /^https?:\/\/(127\.0\.0\.1|localhost):\d+/i.test(item.url || '') && item.webSocketDebuggerUrl) ||
        list.find((item) => item.type === 'page' && !/^data:/i.test(item.url || '') && /antigravity|index\.html/i.test(`${item.url || ''} ${item.title || ''}`)) ||
        list.find((item) => item.type === 'page' && !/^data:/i.test(item.url || '') && item.webSocketDebuggerUrl) ||
        null
      );
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const target = await findTarget();
      if (!target?.webSocketDebuggerUrl) {
        cdpStatus = 'waiting_cdp';
        if (ws) closeSocket();
        return;
      }

      if (!ws || ws.readyState !== 1 || currentDebuggerUrl !== target.webSocketDebuggerUrl) {
        await connectTarget(target.webSocketDebuggerUrl);
      }

      const alive = await evalJs(`globalThis.__agyAccountsDock?.owner === ${owner} ? true : false`);
      if (!alive) {
        const res = await evalJs(buildInjectedScript(owner));
        if (res === 'superseded') {
          await stop();
          return;
        }
        lastSig = '';
        await pushState();
      } else {
        await evalJs('globalThis.__agyAccountsDock?.ensureMounted()');
        await pushState();
      }
      cdpStatus = 'connected';
    } catch {
      cdpStatus = 'unreachable';
      closeSocket();
    } finally {
      busy = false;
    }
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (ws && ws.readyState === 1) {
      try {
        await evalJs(`globalThis.__agyAccountsDock?.owner === ${owner} && globalThis.__agyAccountsDock.dispose()`);
      } catch {}
    }
    closeSocket();
  };

  timer = setInterval(() => { void tick(); }, TICK_INTERVAL_MS);
  timer.unref?.();
  void tick();

  return {
    tick,
    stop,
    pushState,
    armPostSwitchDismiss: (ms = 20000) => evalJs(`globalThis.__agyAccountsDock?.armPostSwitchDismiss(${Number(ms) || 20000})`).catch(() => false),
    status: () => cdpStatus,
  };
}
