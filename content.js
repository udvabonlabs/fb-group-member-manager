(() => {
  'use strict';

  if (window.__FBGMM_INITIALIZED__) return;
  window.__FBGMM_INITIALIZED__ = true;

  const SETTINGS_KEY = 'fbgmm_settings';
  const ACTIVE_RUN_KEY = 'fbgmm_active_run';
  const LAST_SUMMARY_KEY = 'fbgmm_last_summary';
  const GRAPHQL_TEMPLATES_KEY = 'fbgmm_graphql_templates';
  const RECENT_DONE_KEY = 'fbgmm_recent_done';
  const GQL_EVENT_NAME = 'fbgmm:gql_event';

  const ACTIVE_RUN_TTL_MS = 10 * 60 * 1000;
  const SUMMARY_TTL_MS = 2 * 60 * 1000;
  const GRAPHQL_TEMPLATE_TTL_MS = 24 * 60 * 60 * 1000;
  const RECENT_DONE_TTL_MS = 10 * 60 * 1000;
  const MAX_RECENT_DONE = 300;
  const MAX_PERSISTED_KEYS = 500;
  const MAX_PERSISTED_LOGS = 60;
  const DEFAULT_GROUPS_URL = 'https://www.facebook.com/groups/joins/';

  const DEFAULT_SETTINGS = {
    mode: 'row_ban', // row_ban | row_remove | hovercard_remove | graphql_direct
    batchLimit: 50,
    refreshEvery: 5, // 0 disables periodic hard refresh
    minDelaySec: 3,
    maxDelaySec: 6,
    skipNames: '',
    skipNamesByGroup: {},
    deleteRecentActivity: false,
    banFutureProfiles: false,
    remoteEnabled: false,
    remoteMode: 'direct', // direct | bridge
    tgBotToken: '',
    tgChatId: '',
    remotePort: 8787,
    remoteSecret: '',
    minimized: false,
    dockLeft: false,
    panelHidden: false
  };

  const SUCCESS_TOAST_RE = /has been banned|was banned|has been removed from the group|was removed from/i;
  const BLOCK_KEYWORDS_RE = /(temporarily blocked|try again later|something went wrong|something isn['’]t working|couldn['’]t\s+(ban|remove|complete)|can['’]t use this feature|security check|captcha|verify your\s+(account|identity)|rate limit|action blocked|you['’]re restricted|suspicious activity|too fast)/i;

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    running: false,
    paused: false,
    stopRequested: false,
    status: 'idle', // idle | running | paused | done | error
    statusText: 'Idle',
    processedCount: 0,
    skippedCount: 0,
    failedStreak: 0,
    batchDone: 0,
    serialSinceRefresh: 0,
    effectiveLimit: 50,
    processedKeys: new Set(),
    logs: [],
    currentUrl: location.href,
    lastHoveredEl: null,
    activeRun: null,
    remoteStatus: 'off', // off | online | offline | setup | conflict
    remoteHint: '',
    bridgePollInFlight: false,
    graphqlTemplate: null,
    latestAuthParams: {},
    recentDone: {}
  };

  const dom = {};

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function interruptibleSleep(ms, onTick = null) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (state.stopRequested) return false;
      while (state.paused && !state.stopRequested) {
        await sleep(200);
      }
      if (state.stopRequested) return false;
      const remaining = Math.max(0, end - Date.now());
      if (onTick) onTick(remaining);
      await sleep(Math.min(250, remaining));
    }
    return !state.stopRequested;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function normalizeText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  function isGroupMembersPage() {
    return /^\/groups\/[^/]+\/(people|members)\/?$/i.test(location.pathname);
  }

  function getGroupSlug() {
    const m = location.pathname.match(/^\/groups\/([^/?#]+)/i);
    if (!m) return null;
    const slug = m[1];
    if (/^(feed|joins|discover|create)$/i.test(slug)) return null;
    return slug;
  }

  function getMembersUrl() {
    const slug = getGroupSlug();
    return slug ? `https://www.facebook.com/groups/${slug}/people/` : null;
  }

  function buildHrefKey(href) {
    if (!href) return '';
    try {
      const u = new URL(href, location.origin);
      const path = u.pathname.replace(/\/+$/, '');
      if (path.toLowerCase().endsWith('/profile.php')) {
        const id = u.searchParams.get('id');
        return id ? `${u.origin}${path}?id=${id}` : '';
      }
      if (/\/user\/\d+/i.test(path)) {
        return `${u.origin}${path}`;
      }
      if (path && !path.toLowerCase().startsWith('/groups/')) {
        return `${u.origin}${path}`;
      }
      return '';
    } catch {
      return '';
    }
  }

  function getEntryKey(entry) {
    return entry.hrefKey || entry.name.toLowerCase();
  }

  function getFacebookMemberCountText() {
    const candidates = document.querySelectorAll('span, div, h2, h3');
    for (const el of candidates) {
      if (el.children.length > 1) continue;
      const t = normalizeText(el.textContent);
      if (/^Members\s*[·•]\s*[\d,]+$/i.test(t)) {
        return t;
      }
    }
    return '';
  }

  function getCurrentSkipNames() {
    const slug = getGroupSlug();
    const map = state.settings.skipNamesByGroup;
    if (slug && map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, slug)) {
      return String(map[slug] || '');
    }
    return String(state.settings.skipNames || '');
  }

  function getSkipSet() {
    return new Set(
      getCurrentSkipNames()
        .split(/[\n,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
  }

  function addLog(message, level = 'info') {
    const ts = new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    state.logs.push({ ts, message, level });
    if (state.logs.length > 120) state.logs.shift();
    renderLog();
  }

  function setStatus(status, label) {
    state.status = status;
    state.statusText = label;
    renderUI();
  }

  function sendRemoteNotify(message, level = 'info') {
    if (!state.settings.remoteEnabled) return;
    try {
      const mode = state.settings.remoteMode || 'direct';
      if (mode === 'direct') {
        if (!state.settings.tgBotToken || !state.settings.tgChatId) return;
        chrome.runtime.sendMessage(
          {
            type: 'TG_NOTIFY',
            client: 'manager',
            botToken: state.settings.tgBotToken,
            chatId: state.settings.tgChatId,
            message: String(message || ''),
            level
          },
          () => { void chrome.runtime.lastError; }
        );
        return;
      }
      chrome.runtime.sendMessage(
        {
          type: 'BRIDGE_NOTIFY',
          client: 'manager',
          port: state.settings.remotePort || 8787,
          secret: state.settings.remoteSecret || '',
          message: String(message || ''),
          level
        },
        () => { void chrome.runtime.lastError; }
      );
    } catch {
      // Ignore if extension context invalidated
    }
  }

  function storageGet(defaults) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(defaults, (items) => resolve(items || {}));
      } catch {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(obj, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(keys, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  async function loadSettings() {
    const items = await storageGet({ [SETTINGS_KEY]: null });
    state.settings = { ...DEFAULT_SETTINGS, ...(items[SETTINGS_KEY] || {}) };
    return state.settings;
  }

  function saveSettings(patch) {
    state.settings = { ...state.settings, ...patch };
    storageSet({ [SETTINGS_KEY]: state.settings });
  }

  async function loadActiveRun() {
    const items = await storageGet({ [ACTIVE_RUN_KEY]: null });
    return items[ACTIVE_RUN_KEY] || null;
  }

  async function saveActiveRun(run) {
    if (!run) return;
    const keysArr = Array.isArray(run.processedKeys)
      ? run.processedKeys
      : Array.from(state.processedKeys).slice(-MAX_PERSISTED_KEYS);
    const payload = {
      ...run,
      processedKeys: keysArr,
      logs: state.logs.slice(-MAX_PERSISTED_LOGS),
      updatedAt: Date.now()
    };
    state.activeRun = payload;
    await storageSet({ [ACTIVE_RUN_KEY]: payload });
  }

  async function clearActiveRun() {
    state.activeRun = null;
    await storageRemove([ACTIVE_RUN_KEY]);
  }

  async function saveLastSummary(groupSlug, status, statusText) {
    await storageSet({
      [LAST_SUMMARY_KEY]: {
        groupSlug,
        status,
        statusText,
        processedCount: state.processedCount,
        skippedCount: state.skippedCount,
        batchDone: state.batchDone,
        effectiveLimit: state.effectiveLimit,
        logs: state.logs.slice(-MAX_PERSISTED_LOGS),
        savedAt: Date.now()
      }
    });
  }

  async function loadAndConsumeLastSummary(groupSlug) {
    const items = await storageGet({ [LAST_SUMMARY_KEY]: null });
    const summary = items[LAST_SUMMARY_KEY];
    if (!summary) return null;
    await storageRemove([LAST_SUMMARY_KEY]);
    if (summary.groupSlug !== groupSlug) return null;
    if (Date.now() - (summary.savedAt || 0) > SUMMARY_TTL_MS) return null;
    return summary;
  }

  function buildRunSnapshot(overrides = {}) {
    return {
      active: true,
      paused: state.paused,
      groupSlug: getGroupSlug(),
      membersUrl: isGroupMembersPage() ? (location.origin + location.pathname) : getMembersUrl(),
      mode: state.settings.mode,
      batchLimit: state.effectiveLimit,
      refreshEvery: Math.min(100, Math.max(0, parseInt(state.settings.refreshEvery, 10) || 0)),
      batchDone: state.batchDone,
      serialSinceRefresh: state.serialSinceRefresh,
      processedCount: state.processedCount,
      skippedCount: state.skippedCount,
      failedStreak: state.failedStreak,
      nextActionAt: 0,
      inFlightMember: null,
      ...overrides
    };
  }

  async function loadRecentDone() {
    const slug = getGroupSlug() || '_global';
    const items = await storageGet({ [RECENT_DONE_KEY]: {} });
    const all = items[RECENT_DONE_KEY] && typeof items[RECENT_DONE_KEY] === 'object' ? items[RECENT_DONE_KEY] : {};
    const groupBucket = all[slug] && typeof all[slug] === 'object' ? all[slug] : {};
    const now = Date.now();
    const cleaned = {};
    for (const [k, ts] of Object.entries(groupBucket)) {
      if (typeof ts === 'number' && now - ts <= RECENT_DONE_TTL_MS) {
        cleaned[k] = ts;
      }
    }
    state.recentDone = cleaned;
  }

  async function markRecentDone(entryKey, userId) {
    const slug = getGroupSlug() || '_global';
    const now = Date.now();
    const next = { ...state.recentDone };
    if (entryKey) next[entryKey] = now;
    if (userId) next[`uid:${userId}`] = now;
    const entries = Object.entries(next)
      .filter(([, ts]) => now - Number(ts || 0) <= RECENT_DONE_TTL_MS)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .slice(-MAX_RECENT_DONE);
    state.recentDone = Object.fromEntries(entries);
    const items = await storageGet({ [RECENT_DONE_KEY]: {} });
    const all = items[RECENT_DONE_KEY] && typeof items[RECENT_DONE_KEY] === 'object' ? { ...items[RECENT_DONE_KEY] } : {};
    for (const k of Object.keys(all)) {
      if (typeof all[k] !== 'object' || all[k] === null) delete all[k];
    }
    all[slug] = state.recentDone;
    await storageSet({ [RECENT_DONE_KEY]: all });
  }

  function isRecentlyDone(entryKey, userId) {
    const now = Date.now();
    if (entryKey && state.recentDone[entryKey] && now - state.recentDone[entryKey] <= RECENT_DONE_TTL_MS) {
      return true;
    }
    if (userId && state.recentDone[`uid:${userId}`] && now - state.recentDone[`uid:${userId}`] <= RECENT_DONE_TTL_MS) {
      return true;
    }
    return false;
  }

  async function loadGraphqlTemplate() {
    const slug = getGroupSlug() || '_global';
    const items = await storageGet({ [GRAPHQL_TEMPLATES_KEY]: {} });
    const all = items[GRAPHQL_TEMPLATES_KEY] && typeof items[GRAPHQL_TEMPLATES_KEY] === 'object' ? items[GRAPHQL_TEMPLATES_KEY] : {};
    const tpl = all[slug];
    if (!tpl || !tpl.docId || !tpl.friendlyName) {
      state.graphqlTemplate = null;
      return null;
    }
    if (Date.now() - (tpl.capturedAt || 0) > GRAPHQL_TEMPLATE_TTL_MS) {
      delete all[slug];
      state.graphqlTemplate = null;
      await storageSet({ [GRAPHQL_TEMPLATES_KEY]: all });
      return null;
    }
    state.graphqlTemplate = tpl;
    return tpl;
  }

  async function saveGraphqlTemplate(template) {
    const slug = getGroupSlug() || '_global';
    const stored = { ...template, groupSlug: slug, capturedAt: Date.now() };
    state.graphqlTemplate = stored;
    const items = await storageGet({ [GRAPHQL_TEMPLATES_KEY]: {} });
    const all = items[GRAPHQL_TEMPLATES_KEY] && typeof items[GRAPHQL_TEMPLATES_KEY] === 'object' ? { ...items[GRAPHQL_TEMPLATES_KEY] } : {};
    all[slug] = stored;
    await storageSet({ [GRAPHQL_TEMPLATES_KEY]: all });
  }

  async function clearGraphqlTemplate() {
    const slug = getGroupSlug() || '_global';
    state.graphqlTemplate = null;
    const items = await storageGet({ [GRAPHQL_TEMPLATES_KEY]: {} });
    const all = items[GRAPHQL_TEMPLATES_KEY] && typeof items[GRAPHQL_TEMPLATES_KEY] === 'object' ? { ...items[GRAPHQL_TEMPLATES_KEY] } : {};
    delete all[slug];
    await storageSet({ [GRAPHQL_TEMPLATES_KEY]: all });
  }

  function dispatchEscape() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
  }

  // Single native click avoids double-toggling Facebook Comet popovers
  function safeClick(el) {
    if (!el) return;
    el.click();
  }

  function dispatchPointerPress(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, clientX, clientY, button: 0, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, clientX, clientY, button: 0, pointerType: 'mouse' }));
  }

  function dispatchHoverEvents(el) {
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);

    const targets = [el];
    const innerSpan = el.querySelector('span');
    if (innerSpan && innerSpan !== el) targets.push(innerSpan);

    for (const target of targets) {
      const evOpts = { bubbles: true, cancelable: true, view: window, clientX, clientY, screenX: clientX, screenY: clientY, pointerType: 'mouse' };
      const enterOpts = { bubbles: false, cancelable: false, view: window, clientX, clientY, screenX: clientX, screenY: clientY, pointerType: 'mouse' };
      target.dispatchEvent(new PointerEvent('pointerover', evOpts));
      target.dispatchEvent(new PointerEvent('pointerenter', enterOpts));
      target.dispatchEvent(new MouseEvent('mouseover', evOpts));
      target.dispatchEvent(new MouseEvent('mouseenter', enterOpts));
      target.dispatchEvent(new MouseEvent('mousemove', evOpts));
    }
    state.lastHoveredEl = el;
  }

  function dispatchLeaveEvents(el) {
    if (!el || !el.isConnected) return;
    const targets = [el];
    const innerSpan = el.querySelector('span');
    if (innerSpan && innerSpan !== el) targets.push(innerSpan);

    for (const target of targets) {
      target.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, cancelable: true, pointerType: 'mouse' }));
      target.dispatchEvent(new PointerEvent('pointerleave', { bubbles: false, cancelable: false, pointerType: 'mouse' }));
      target.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true }));
      target.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, cancelable: false }));
    }
  }

  async function waitFor(predicate, timeoutMs = 5000, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (state.stopRequested) return null;
      const result = predicate();
      if (result) return result;
      await sleep(intervalMs);
    }
    return null;
  }

  function findVisibleViewProfileElement() {
    const candidates = document.querySelectorAll('a, button, [role="button"], span');
    let match = null;
    for (const el of candidates) {
      if (el.closest('.fbgmm-root')) continue;
      if (!isVisible(el)) continue;
      if (/^view profile$/i.test(normalizeText(el.textContent))) {
        const btn = el.closest('[role="button"], button, a');
        if (btn && isVisible(btn) && /^view profile$/i.test(normalizeText(btn.textContent))) {
          match = btn;
        } else {
          match = el;
        }
      }
    }
    return match;
  }

  async function dismissHovercard() {
    if (state.lastHoveredEl) {
      dispatchLeaveEvents(state.lastHoveredEl);
      state.lastHoveredEl = null;
    }
    dispatchEscape();

    const start = Date.now();
    while (Date.now() - start < 1800) {
      if (!findVisibleViewProfileElement()) break;
      await sleep(120);
    }
    await sleep(160);
  }

  function isRealNavigationLink(el) {
    if (!el || el.tagName !== 'A') return false;
    const href = (el.getAttribute('href') || '').trim();
    if (!href || href === '#' || /^javascript:/i.test(href)) return false;
    return true;
  }

  function findHovercardContainer(vpEl) {
    let curr = vpEl.parentElement;
    for (let i = 0; i < 8 && curr && curr !== document.body; i++) {
      const rect = curr.getBoundingClientRect();
      if (rect.width >= 240 && rect.width <= 540 && rect.height >= 90 && rect.height <= 500) {
        return curr;
      }
      curr = curr.parentElement;
    }
    return null;
  }

  function findHovercardMenuButton(vpEl) {
    const vpRect = vpEl.getBoundingClientRect();
    const vpCenterY = vpRect.top + vpRect.height / 2;
    const container = findHovercardContainer(vpEl);
    const scopes = container ? [container, document] : [document];

    for (const scope of scopes) {
      const candidates = scope.querySelectorAll('button, [role="button"], div[tabindex="0"], a[role="button"], a');
      const matches = [];

      for (const el of candidates) {
        if (el === vpEl || el.contains(vpEl) || vpEl.contains(el)) continue;
        if (el.closest('.fbgmm-root')) continue;
        if (!isVisible(el)) continue;
        if (isRealNavigationLink(el)) continue;

        const txt = normalizeText(el.textContent);
        const aria = normalizeText(el.getAttribute('aria-label') || '');
        if (/^(view profile|message|add friend|follow|following|poke)$/i.test(txt)) continue;
        if (/^(view profile|message|add friend|follow|following|poke)$/i.test(aria)) continue;
        if (txt !== '' && txt !== '...' && txt !== '…') continue;

        const rect = el.getBoundingClientRect();
        if (rect.width < 24 || rect.width > 72 || rect.height < 24 || rect.height > 56) continue;

        const centerY = rect.top + rect.height / 2;
        if (Math.abs(centerY - vpCenterY) >= 28) continue;
        if (rect.left < vpRect.right - 8 || rect.left > vpRect.right + 280) continue;

        matches.push({ el, rect });
      }

      if (matches.length > 0) {
        matches.sort((a, b) => {
          const aMore = /more|action|option/i.test(a.el.getAttribute('aria-label') || '') ? 1 : 0;
          const bMore = /more|action|option/i.test(b.el.getAttribute('aria-label') || '') ? 1 : 0;
          if (aMore !== bMore) return bMore - aMore;
          return a.rect.left - b.rect.left;
        });
        return matches[0].el;
      }
    }
    return null;
  }

  function findMenuItemMatching(targetLabel) {
    const target = targetLabel.toLowerCase();
    const isMatch = (item) => {
      if (!item || item.closest('.fbgmm-root') || !isVisible(item)) return false;
      const raw = String(item.innerText || item.textContent || '');
      const full = normalizeText(raw).toLowerCase();
      const firstLine = normalizeText(raw.split('\n')[0] || '').toLowerCase();
      if (!full) return false;
      if (target === 'ban from group' && /(suspend|limit|manage|pre-approve|invite|remove)/i.test(firstLine)) {
        return false;
      }
      if (target === 'remove member' && /(suspend|limit|manage|pre-approve|invite|ban)/i.test(firstLine)) {
        return false;
      }
      return (
        full === target ||
        firstLine === target ||
        full.startsWith(`${target} `) ||
        firstLine.startsWith(`${target} `)
      );
    };

    const menus = Array.from(document.querySelectorAll('[role="menu"]')).filter(
      (m) => !m.closest('.fbgmm-root') && isVisible(m)
    );
    for (let i = menus.length - 1; i >= 0; i--) {
      const items = menus[i].querySelectorAll('[role="menuitem"]');
      for (const item of items) {
        if (isMatch(item)) return item;
      }
    }

    const allItems = document.querySelectorAll('[role="menuitem"]');
    for (let i = allItems.length - 1; i >= 0; i--) {
      if (isMatch(allItems[i])) return allItems[i];
    }
    return null;
  }

  function listVisibleMenuItems() {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')).filter(
      (el) => !el.closest('.fbgmm-root') && isVisible(el)
    );
    return items.map((el) => normalizeText((el.innerText || el.textContent || '').split('\n')[0])).filter(Boolean).slice(0, 10);
  }

  function isButtonEnabled(btn) {
    if (!btn) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true') return false;
    return true;
  }

  function isDialogConfirmButton(btn, allowRemove) {
    if (!btn || !isVisible(btn) || !isButtonEnabled(btn)) return false;
    if (btn.getAttribute('role') === 'checkbox' || btn.querySelector('[role="checkbox"], input[type="checkbox"]')) {
      return false;
    }

    const txt = normalizeText(btn.textContent).toLowerCase();
    const aria = normalizeText(btn.getAttribute('aria-label') || '').toLowerCase();
    for (const c of [txt, aria].filter(Boolean)) {
      if (c === 'cancel' || c === 'close' || c === 'back') return false;
      if (/future profiles|recent activity/i.test(c)) return false;
      if (c === 'confirm') return true;
      if (!allowRemove && (c === 'ban' || c === 'ban member' || c === 'ban from group' || (/^ban\s+\S+/.test(c) && c.length <= 40))) {
        return true;
      }
      if (allowRemove && (c === 'remove' || c === 'remove member' || (/^remove\s+\S+/.test(c) && c.length <= 40))) {
        return true;
      }
    }
    return false;
  }

  function findVisibleConfirmDialog(allowRemove) {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(
      (d) => !d.closest('.fbgmm-root') && isVisible(d)
    );
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      const btns = Array.from(d.querySelectorAll('button, [role="button"]'));
      if (btns.length === 0) continue;

      const textLower = normalizeText(d.textContent).toLowerCase();
      const nonCloseBtns = btns.filter((b) => {
        const t = normalizeText(b.textContent || b.getAttribute('aria-label') || '').toLowerCase();
        return t && t !== 'close';
      });
      if (nonCloseBtns.length === 0 && textLower.includes('loading')) {
        continue;
      }

      for (const btn of btns) {
        if (isDialogConfirmButton(btn, allowRemove)) {
          return { dialog: d, confirmBtn: btn };
        }
      }
    }
    return null;
  }

  function findVisibleDialogWithNext() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(
      (d) => !d.closest('.fbgmm-root') && isVisible(d)
    );
    for (let i = dialogs.length - 1; i >= 0; i--) {
      const d = dialogs[i];
      const btns = Array.from(d.querySelectorAll('button, [role="button"]'));
      for (const btn of btns) {
        if (!isVisible(btn) || !isButtonEnabled(btn)) continue;
        if (btn.getAttribute('role') === 'checkbox' || btn.querySelector('[role="checkbox"], input[type="checkbox"]')) {
          continue;
        }
        const txt = normalizeText(btn.textContent).toLowerCase();
        const aria = normalizeText(btn.getAttribute('aria-label') || '').toLowerCase();
        if (txt === 'next' || aria === 'next' || txt === 'continue' || aria === 'continue') {
          return { dialog: d, nextBtn: btn };
        }
      }
    }
    return null;
  }

  function listVisibleDialogButtons() {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).filter(
      (d) => !d.closest('.fbgmm-root') && isVisible(d)
    );
    if (dialogs.length === 0) return [];
    const top = dialogs[dialogs.length - 1];
    return Array.from(top.querySelectorAll('button, [role="button"]'))
      .filter((b) => isVisible(b))
      .map((b) => normalizeText(b.textContent || b.getAttribute('aria-label') || ''))
      .filter(Boolean)
      .slice(0, 12);
  }

  function getCheckboxLabelText(box, dialog) {
    const parts = [];
    const aria = box.getAttribute('aria-label');
    if (aria) parts.push(aria);

    const labelledBy = box.getAttribute('aria-labelledby');
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const lbl = document.getElementById(id);
        if (lbl) parts.push(lbl.textContent);
      }
    }

    if (box.id) {
      const lbl = dialog.querySelector(`label[for="${CSS.escape(box.id)}"]`);
      if (lbl) parts.push(lbl.textContent);
    }

    const parentLabel = box.closest('label');
    if (parentLabel) parts.push(parentLabel.textContent);

    let curr = box.parentElement;
    for (let i = 0; i < 2 && curr && curr !== dialog; i++) {
      const text = normalizeText(curr.textContent);
      if (text && text.length <= 220) {
        parts.push(text);
      }
      curr = curr.parentElement;
    }

    return normalizeText(parts.join(' ')).toLowerCase();
  }

  function isCheckboxChecked(box) {
    if (box.tagName === 'INPUT' && box.type === 'checkbox') return Boolean(box.checked);
    return box.getAttribute('aria-checked') === 'true';
  }

  function checkSafetyCheckboxesUnchecked(dialog) {
    const boxes = dialog.querySelectorAll('[role="checkbox"], input[type="checkbox"]');
    for (const box of boxes) {
      if (isCheckboxChecked(box)) return false;
    }
    return true;
  }

  async function syncBanDialogCheckboxes(dialog) {
    try {
      const boxes = dialog.querySelectorAll('[role="checkbox"], input[type="checkbox"]');
      for (const box of boxes) {
        if (!isVisible(box)) continue;
        const desc = getCheckboxLabelText(box, dialog);
        let desired = null;

        if (/delete recent activity|last 7 days/i.test(desc)) {
          desired = Boolean(state.settings.deleteRecentActivity);
        } else if (/future profiles|creates? another profile/i.test(desc)) {
          desired = Boolean(state.settings.banFutureProfiles);
        }

        if (desired === null) continue;
        if (isCheckboxChecked(box) !== desired) {
          safeClick(box);
          await sleep(160);
        }
      }
    } catch (err) {
      addLog(`Checkbox sync skipped: ${err && err.message ? err.message : 'unknown error'}`, 'warn');
    }
  }

  async function waitThroughDialogSteps(isBanAction, memberName) {
    for (let step = 0; step < 4; step++) {
      const found = await waitFor(
        () => {
          const confirm = findVisibleConfirmDialog(!isBanAction);
          if (confirm) return { kind: 'confirm', ...confirm };
          const next = findVisibleDialogWithNext();
          if (next) return { kind: 'next', ...next };
          return null;
        },
        step === 0 ? 7000 : 5000,
        180
      );

      if (!found) break;

      if (found.kind === 'confirm') {
        return { ok: true, dialogInfo: { dialog: found.dialog, confirmBtn: found.confirmBtn } };
      }

      if (!isBanAction) {
        const stepText = normalizeText(found.dialog.textContent);
        if (/you['’]re banning/i.test(stepText)) {
          return { ok: false, fatal: true, reason: `Safety stop: dialog looked like Ban instead of Remove for ${memberName}.` };
        }
        if (!checkSafetyCheckboxesUnchecked(found.dialog)) {
          return { ok: false, fatal: true, reason: `Safety stop: an optional checkbox was unexpectedly checked for ${memberName}.` };
        }
      } else {
        await sleep(220);
        await syncBanDialogCheckboxes(found.dialog);
      }

      addLog(`Dialog step ${step + 1}: clicking Next for ${memberName}...`, 'info');
      safeClick(found.nextBtn);
      await sleep(450);
    }

    const err = checkForBlockOrError();
    const seenBtns = listVisibleDialogButtons();
    const extra = seenBtns.length > 0 ? ` [dialog buttons: ${seenBtns.join(', ')}]` : '';
    return {
      ok: false,
      fatal: Boolean(err),
      reason: err || `Confirmation dialog not ready for ${memberName}${extra}`
    };
  }

  function checkForBlockOrError() {
    const alerts = document.querySelectorAll('[role="alert"]');
    for (const el of alerts) {
      if (el.closest('.fbgmm-root')) continue;
      if (!isVisible(el)) continue;
      const text = normalizeText(el.textContent);
      if (!text || SUCCESS_TOAST_RE.test(text)) continue;
      if (BLOCK_KEYWORDS_RE.test(text)) {
        return `Alert: ${text}`;
      }
    }

    const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
    for (const el of dialogs) {
      if (el.closest('.fbgmm-root')) continue;
      if (!isVisible(el)) continue;
      const text = normalizeText(el.textContent);
      if (!text) continue;
      if (/(temporarily blocked|try again later|security check|captcha|verify your\s+(account|identity)|action blocked|you['’]re restricted|can['’]t use this feature|something isn['’]t working)/i.test(text)) {
        return `Dialog: ${text.slice(0, 180)}`;
      }
    }
    return null;
  }

  function isAdminOrModeratorRow(row) {
    if (!row) return false;
    const spans = row.querySelectorAll('span, div');
    for (const s of spans) {
      if (s.children.length > 0) continue;
      const t = normalizeText(s.textContent);
      if (/^(Admin|Moderator|Group creator|Page admin)$/i.test(t)) {
        return true;
      }
    }

    let section = row.parentElement;
    for (let i = 0; i < 6 && section && section !== document.body; i++) {
      const heading = section.querySelector('h2, h3, [role="heading"]');
      if (heading) {
        const ht = normalizeText(heading.textContent);
        if (/admins?\s*(&|and)\s*moderators?/i.test(ht)) {
          return true;
        }
        break;
      }
      section = section.parentElement;
    }
    return false;
  }

  function extractNumericUserId(row) {
    if (!row) return '';
    const anchors = row.querySelectorAll('a[href]');
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const m1 = href.match(/\/user\/(\d{5,})/i);
      if (m1) return m1[1];
    }
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      const m2 = href.match(/[?&]id=(\d{5,})/i);
      if (m2) return m2[1];
    }
    return '';
  }

  function extractRowInfo(row, actionBtn) {
    const label = actionBtn.getAttribute('aria-label') || '';
    let name = '';
    const m = label.match(/(?:Member actions for|actions for)\s+(.+)$/i);
    if (m) name = normalizeText(m[1]);

    const links = Array.from(row.querySelectorAll('a[role="link"], a')).filter((a) => isVisible(a));
    let nameLink = null;
    if (name) {
      nameLink = links.find((a) => normalizeText(a.textContent) === name) || null;
    }
    if (!nameLink) {
      nameLink = links.find((a) => normalizeText(a.textContent).length > 0 && !/^(Profile photo of)/i.test(a.getAttribute('aria-label') || '')) || null;
      if (!name && nameLink) name = normalizeText(nameLink.textContent);
    }

    const rawHref = nameLink ? (nameLink.getAttribute('href') || '') : '';
    const hrefKey = buildHrefKey(rawHref);
    const userId = extractNumericUserId(row);

    return { row, actionBtn, name, nameLink, hrefKey, userId };
  }

  function findMemberRows() {
    const rows = [];
    const seenButtons = new Set();

    const listItems = document.querySelectorAll('[role="listitem"]');
    for (const row of listItems) {
      if (row.closest('.fbgmm-root')) continue;
      if (!isVisible(row)) continue;

      let actionBtn = row.querySelector('[aria-label^="Member actions for "]');
      if (!actionBtn) actionBtn = row.querySelector('[aria-label*="actions for "]');
      if (!actionBtn) actionBtn = row.querySelector('button[aria-label="Group member actions"], [role="button"][aria-label="Group member actions"]');
      if (!actionBtn || seenButtons.has(actionBtn)) continue;

      seenButtons.add(actionBtn);
      rows.push(extractRowInfo(row, actionBtn));
    }

    if (rows.length === 0) {
      const actionBtns = document.querySelectorAll('[aria-label^="Member actions for "], [aria-label="Group member actions"]');
      for (const actionBtn of actionBtns) {
        if (actionBtn.closest('.fbgmm-root') || !isVisible(actionBtn) || seenButtons.has(actionBtn)) continue;
        const row = actionBtn.closest('[role="listitem"]') || actionBtn.parentElement?.parentElement || actionBtn.parentElement;
        if (!row) continue;
        seenButtons.add(actionBtn);
        rows.push(extractRowInfo(row, actionBtn));
      }
    }

    return rows;
  }

  // ---- Direct GraphQL Helpers ----
  function setValueAtPath(obj, path, value) {
    if (!obj || !Array.isArray(path) || path.length === 0) return false;
    let curr = obj;
    for (let i = 0; i < path.length - 1; i++) {
      if (curr == null || typeof curr !== 'object') return false;
      curr = curr[path[i]];
    }
    if (curr == null || typeof curr !== 'object') return false;
    curr[path[path.length - 1]] = value;
    return true;
  }

  function makeClientMutationId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch { /* fallback below */ }
    return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function tryResolveFromResponseText(text) {
    const cleaned = String(text || '').replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
    if (!cleaned) return { parsed: false };

    const lines = cleaned.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    let parsedAny = false;

    for (const line of lines) {
      let json;
      try {
        json = JSON.parse(line);
      } catch {
        continue;
      }
      parsedAny = true;

      if (json.error) {
        const msg = json.errorDescription || json.errorSummary || String(json.error);
        return { parsed: true, ok: false, errorMessage: msg, rawPreview: cleaned.slice(0, 220) };
      }
      if (json.errorSummary) {
        const msg = json.errorDescription ? `${json.errorSummary}: ${json.errorDescription}` : json.errorSummary;
        return { parsed: true, ok: false, errorMessage: msg, rawPreview: cleaned.slice(0, 220) };
      }
      if (Array.isArray(json.errors) && json.errors.length > 0) {
        const first = json.errors[0];
        const msg = (first && (first.message || first.description || first.summary)) || 'GraphQL returned errors';
        return { parsed: true, ok: false, errorMessage: msg, rawPreview: cleaned.slice(0, 220) };
      }
      if (json.payload && json.payload.error) {
        return { parsed: true, ok: false, errorMessage: String(json.payload.error), rawPreview: cleaned.slice(0, 220) };
      }
    }

    if (!parsedAny) return { parsed: false };
    return { parsed: true, ok: true, errorMessage: '', rawPreview: cleaned.slice(0, 220) };
  }

  function executeGraphqlMutation(template, userId, timeoutMs = 12000) {
    return new Promise((resolve) => {
      if (!template || !template.docId || !template.friendlyName || !Array.isArray(template.userIdPath)) {
        resolve({ ok: false, httpStatus: 0, errorMessage: 'Invalid GraphQL template', rawPreview: '' });
        return;
      }
      if (!/^\d{5,}$/.test(String(userId || ''))) {
        resolve({ ok: false, httpStatus: 0, errorMessage: 'Invalid numeric user ID', rawPreview: '' });
        return;
      }

      const varsClone = JSON.parse(JSON.stringify(template.variables));
      const newVal = template.isArray ? [String(userId)] : String(userId);
      if (!setValueAtPath(varsClone, template.userIdPath, newVal)) {
        resolve({ ok: false, httpStatus: 0, errorMessage: 'Failed to substitute user ID in template variables', rawPreview: '' });
        return;
      }

      if (Array.isArray(template.clientMutationIdPath) && template.clientMutationIdPath.length > 0) {
        setValueAtPath(varsClone, template.clientMutationIdPath, makeClientMutationId());
      }

      const params = new URLSearchParams();
      const baseForm = template.formParams && typeof template.formParams === 'object' ? template.formParams : {};
      for (const [k, v] of Object.entries(baseForm)) {
        params.set(k, String(v));
      }
      for (const [k, v] of Object.entries(state.latestAuthParams || {})) {
        if (k === '__x_asbd_id') continue;
        if (v !== undefined && v !== '') params.set(k, String(v));
      }
      if (!params.get('fb_dtsg')) {
        const dtsgInput = document.querySelector('input[name="fb_dtsg"]');
        if (dtsgInput && dtsgInput.value) params.set('fb_dtsg', dtsgInput.value);
      }
      params.set('fb_api_req_friendly_name', template.friendlyName);
      params.set('doc_id', String(template.docId));
      params.set('variables', JSON.stringify(varsClone));

      const requestUrl = template.requestUrl && template.requestUrl.indexOf('/api/graphql') !== -1
        ? template.requestUrl
        : 'https://www.facebook.com/api/graphql/';
      const hasDtsg = Boolean(params.get('fb_dtsg'));
      const userIdPathStr = template.userIdPath.join('.');
      const startedAt = Date.now();
      let settled = false;

      const xhr = new XMLHttpRequest();
      const diag = (stage) => {
        const elapsed = Date.now() - startedAt;
        const bytes = (xhr.responseText || '').length;
        return `${stage} (readyState=${xhr.readyState}, status=${xhr.status}, bytes=${bytes}, elapsed=${elapsed}ms, dtsg=${hasDtsg}, path=${userIdPathStr})`;
      };

      const finish = (result, shouldAbort) => {
        if (settled) return;
        settled = true;
        if (shouldAbort && xhr.readyState < 4) {
          try { xhr.abort(); } catch { /* ignore */ }
        }
        resolve(result);
      };

      xhr.open('POST', requestUrl, true);
      xhr.withCredentials = true;
      xhr.timeout = timeoutMs;
      xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
      xhr.setRequestHeader('X-FB-Friendly-Name', template.friendlyName);

      const lsd = params.get('lsd') || (template.headers && template.headers['x-fb-lsd']);
      if (lsd) xhr.setRequestHeader('X-FB-LSD', lsd);

      const asbdId = (template.headers && template.headers['x-asbd-id']) || state.latestAuthParams.__x_asbd_id;
      if (asbdId) xhr.setRequestHeader('X-ASBD-ID', String(asbdId));

      xhr.onprogress = () => {
        if (settled) return;
        if (xhr.status >= 200 && xhr.status < 300) {
          const check = tryResolveFromResponseText(xhr.responseText);
          if (check.parsed) {
            finish({ ok: check.ok, httpStatus: xhr.status, errorMessage: check.errorMessage, rawPreview: check.rawPreview }, true);
          }
        }
      };

      xhr.onload = () => {
        if (settled) return;
        if (xhr.status < 200 || xhr.status >= 300) {
          finish({ ok: false, httpStatus: xhr.status, errorMessage: diag(`HTTP ${xhr.status} ${xhr.statusText || ''}`.trim()), rawPreview: String(xhr.responseText || '').slice(0, 220) }, false);
          return;
        }
        const check = tryResolveFromResponseText(xhr.responseText);
        if (!check.parsed) {
          finish({ ok: false, httpStatus: xhr.status, errorMessage: diag('Non-JSON response'), rawPreview: String(xhr.responseText || '').slice(0, 220) }, false);
          return;
        }
        finish({ ok: check.ok, httpStatus: xhr.status, errorMessage: check.errorMessage, rawPreview: check.rawPreview }, false);
      };

      xhr.onerror = () => {
        finish({ ok: false, httpStatus: xhr.status || 0, errorMessage: diag('XHR network error'), rawPreview: '' }, false);
      };

      xhr.ontimeout = () => {
        finish({ ok: false, httpStatus: xhr.status || 0, errorMessage: diag(`XHR timed out (${Math.round(timeoutMs / 1000)}s)`), rawPreview: String(xhr.responseText || '').slice(0, 220) }, false);
      };

      try {
        xhr.send(params.toString());
      } catch (err) {
        finish({ ok: false, httpStatus: 0, errorMessage: diag(`XHR send error: ${err && err.message ? err.message : 'unknown'}`), rawPreview: '' }, false);
      }
    });
  }

  function setupGraphqlEventListener() {
    document.addEventListener(GQL_EVENT_NAME, async (event) => {
      if (!event || !event.detail) return;
      let data;
      try {
        data = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
      } catch {
        return;
      }
      if (!data || !data.type) return;

      if (data.type === 'AUTH_REFRESH' && data.authParams && typeof data.authParams === 'object') {
        Object.assign(state.latestAuthParams, data.authParams);
        return;
      }

      if (data.type === 'TEMPLATE_CAPTURED' && data.template) {
        const prev = state.graphqlTemplate;
        const isNew = !prev || prev.docId !== data.template.docId || prev.friendlyName !== data.template.friendlyName;
        await saveGraphqlTemplate(data.template);
        renderUI();
        if (isNew) {
          const msg = `Auto-captured GQL template: ${data.template.friendlyName} (doc_id: ${data.template.docId})`;
          addLog(msg, 'ok');
          sendRemoteNotify(msg, 'ok');
        }
      }
    });
  }

  // ---- Action Processors ----
  async function openRowMenuAndFindItem(actionBtn, targetLabel) {
    safeClick(actionBtn);
    let item = await waitFor(() => findMenuItemMatching(targetLabel), 2500, 120);
    if (item) return item;

    if (listVisibleMenuItems().length === 0) {
      dispatchPointerPress(actionBtn);
      item = await waitFor(() => findMenuItemMatching(targetLabel), 2500, 120);
    }
    return item;
  }

  async function processRowActionMenu(entry, targetMenuLabel, isBanAction, beforeConfirm) {
    const { actionBtn, name } = entry;
    actionBtn.scrollIntoView({ block: 'center', behavior: 'instant' });
    await dismissHovercard();
    await sleep(160);

    const item = await openRowMenuAndFindItem(actionBtn, targetMenuLabel);
    if (!item) {
      const seenItems = listVisibleMenuItems();
      dispatchEscape();
      const extra = seenItems.length > 0 ? ` [seen menu: ${seenItems.join(', ')}]` : ' [menu did not open]';
      return { ok: false, reason: `'${targetMenuLabel}' not found for ${name}${extra}` };
    }

    safeClick(item);

    const stepRes = await waitThroughDialogSteps(isBanAction, name);
    if (!stepRes.ok) {
      dispatchEscape();
      return { ok: false, fatal: stepRes.fatal, reason: stepRes.reason };
    }

    const dialogInfo = stepRes.dialogInfo;
    await sleep(220);

    if (!isBanAction) {
      const dlgText = normalizeText(dialogInfo.dialog.textContent);
      if (/you['’]re banning/i.test(dlgText)) {
        dispatchEscape();
        return { ok: false, fatal: true, reason: `Safety stop: dialog looked like Ban instead of Remove for ${name}.` };
      }
      if (!checkSafetyCheckboxesUnchecked(dialogInfo.dialog)) {
        dispatchEscape();
        return { ok: false, fatal: true, reason: `Safety stop: an optional checkbox was unexpectedly checked for ${name}.` };
      }
    } else {
      await syncBanDialogCheckboxes(dialogInfo.dialog);
    }

    if (beforeConfirm) await beforeConfirm();

    safeClick(dialogInfo.confirmBtn);

    const closed = await waitFor(() => !findVisibleConfirmDialog(!isBanAction), 6000, 150);
    if (!closed && isGroupMembersPage()) {
      return { ok: false, reason: `Confirmation dialog did not close for ${name}` };
    }

    await sleep(600);
    return { ok: true };
  }

  async function processRowHovercardRemove(entry, beforeConfirm) {
    const { name, nameLink } = entry;
    if (!nameLink) {
      return { ok: false, reason: `No profile link found for ${name}` };
    }

    nameLink.scrollIntoView({ block: 'center', behavior: 'instant' });
    await dismissHovercard();

    dispatchHoverEvents(nameLink);
    let vpEl = await waitFor(findVisibleViewProfileElement, 3500, 150);
    if (!vpEl) {
      const photoLink = entry.row && entry.row.querySelector('a[aria-label^="Profile photo of"], a[href*="/user/"]');
      if (photoLink && photoLink !== nameLink && isVisible(photoLink)) {
        await dismissHovercard();
        dispatchHoverEvents(photoLink);
        vpEl = await waitFor(findVisibleViewProfileElement, 3500, 150);
      }
    }
    if (!vpEl) {
      await dismissHovercard();
      dispatchHoverEvents(nameLink);
      vpEl = await waitFor(findVisibleViewProfileElement, 3500, 150);
    }
    if (!vpEl) {
      return { ok: false, reason: `Hovercard did not open for ${name}` };
    }

    await sleep(350);

    const menuBtn = findHovercardMenuButton(vpEl);
    if (!menuBtn) {
      await dismissHovercard();
      return { ok: false, reason: `No hovercard '...' button found for ${name}` };
    }

    safeClick(menuBtn);
    let removeItem = await waitFor(() => findMenuItemMatching('Remove member'), 2500, 120);
    if (!removeItem && listVisibleMenuItems().length === 0) {
      dispatchPointerPress(menuBtn);
      removeItem = await waitFor(() => findMenuItemMatching('Remove member'), 2500, 120);
    }
    if (!removeItem) {
      const seenItems = listVisibleMenuItems();
      await dismissHovercard();
      const extra = seenItems.length > 0 ? ` [seen menu: ${seenItems.join(', ')}]` : ' [menu did not open]';
      return { ok: false, reason: `No 'Remove member' option in hovercard menu for ${name}${extra}` };
    }

    safeClick(removeItem);

    const stepRes = await waitThroughDialogSteps(false, name);
    if (!stepRes.ok) {
      dispatchEscape();
      return { ok: false, fatal: stepRes.fatal, reason: stepRes.reason };
    }

    const dialogInfo = stepRes.dialogInfo;
    const dlgText = normalizeText(dialogInfo.dialog.textContent);
    if (/you['’]re banning/i.test(dlgText)) {
      dispatchEscape();
      return { ok: false, fatal: true, reason: `Safety stop: dialog looked like Ban instead of Remove for ${name}.` };
    }
    if (!checkSafetyCheckboxesUnchecked(dialogInfo.dialog)) {
      dispatchEscape();
      return { ok: false, fatal: true, reason: `Safety stop: an optional checkbox was unexpectedly checked for ${name}.` };
    }

    if (beforeConfirm) await beforeConfirm();

    safeClick(dialogInfo.confirmBtn);

    const closed = await waitFor(() => !findVisibleConfirmDialog(true), 6000, 150);
    if (!closed && isGroupMembersPage()) {
      return { ok: false, reason: `Confirmation dialog did not close for ${name}` };
    }

    await sleep(600);
    return { ok: true };
  }

  async function processRowGraphqlDirect(entry) {
    if (!state.graphqlTemplate) {
      return {
        ok: false,
        fatal: true,
        reason: 'No GraphQL template captured yet. Run Test 1 Member in a 3-dot/Hovercard mode (or manually ban/remove 1 member once) to auto-capture.'
      };
    }
    if (!entry.userId) {
      return { ok: false, skipOnly: true, reason: `No numeric user ID found for ${entry.name}` };
    }

    const res = await executeGraphqlMutation(state.graphqlTemplate, entry.userId);
    if (!res || !res.ok) {
      const statusPart = res && res.httpStatus ? `[HTTP ${res.httpStatus}] ` : '';
      const detail = (res && res.errorMessage) || 'Unknown GraphQL error';
      const preview = res && res.rawPreview ? ` | ${res.rawPreview.slice(0, 120)}` : '';
      return { ok: false, fatal: true, reason: `GraphQL error for ${entry.name}: ${statusPart}${detail}${preview}` };
    }

    if (entry.row && entry.row.style) {
      entry.row.style.opacity = '0.35';
      entry.row.style.textDecoration = 'line-through';
      entry.row.style.pointerEvents = 'none';
    }
    return { ok: true };
  }

  async function waitForMembersRows(timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (state.stopRequested) return false;
      if (findMemberRows().length > 0) return true;
      await sleep(250);
    }
    return false;
  }

  async function runLoop(limitOverride = null, resumeRun = null) {
    if (state.running) return;
    if (!isGroupMembersPage()) {
      addLog('Please open the group People / Members list page first.', 'warn');
      return;
    }

    const groupSlug = getGroupSlug();
    const membersUrl = (resumeRun && resumeRun.membersUrl) || (location.origin + location.pathname);
    const mode = resumeRun && resumeRun.mode ? resumeRun.mode : (state.settings.mode || 'row_ban');
    const minDelaySec = Math.max(1, Number(state.settings.minDelaySec) || 3);
    const maxDelaySec = Math.max(minDelaySec, Number(state.settings.maxDelaySec) || 6);
    const refreshEvery = resumeRun
      ? Math.min(100, Math.max(0, parseInt(resumeRun.refreshEvery, 10) || 0))
      : Math.min(100, Math.max(0, parseInt(state.settings.refreshEvery, 10) || 0));

    let batchLimit;
    if (resumeRun) {
      batchLimit = Math.min(500, Math.max(1, Number(resumeRun.batchLimit) || 50));
      state.batchDone = Number(resumeRun.batchDone) || 0;
      state.serialSinceRefresh = Number(resumeRun.serialSinceRefresh) || 0;
      state.paused = Boolean(resumeRun.paused);
    } else {
      batchLimit = limitOverride != null
        ? limitOverride
        : Math.min(500, Math.max(1, Number(state.settings.batchLimit) || 50));
      state.batchDone = 0;
      state.serialSinceRefresh = 0;
      state.paused = false;
    }

    state.running = true;
    state.stopRequested = false;
    state.effectiveLimit = batchLimit;
    let emptyScrollRetries = 0;
    let navigatingForResume = false;

    if (resumeRun) {
      setStatus(
        state.paused ? 'paused' : 'running',
        state.paused ? `Paused (${state.batchDone}/${batchLimit})` : `Resuming (${state.batchDone}/${batchLimit})`
      );
      await saveActiveRun(buildRunSnapshot({ groupSlug, membersUrl, mode, batchLimit, refreshEvery }));
    } else {
      state.failedStreak = 0;
      setStatus('running', `Running (0/${batchLimit})`);
      const refText = mode === 'graphql_direct' ? 'no reload' : (refreshEvery > 0 ? `refresh/${refreshEvery}` : 'no auto-refresh');
      const startMsg = `Started: mode=${mode}, limit=${batchLimit}, ${refText}, delay=${minDelaySec}-${maxDelaySec}s`;
      addLog(startMsg, 'info');
      sendRemoteNotify(startMsg, 'info');
      await saveActiveRun(buildRunSnapshot({ groupSlug, membersUrl, mode, batchLimit, refreshEvery }));
    }

    try {
      if (resumeRun && resumeRun.nextActionAt && resumeRun.nextActionAt > Date.now()) {
        const remaining = resumeRun.nextActionAt - Date.now();
        addLog(`Waiting ${(remaining / 1000).toFixed(1)}s before next member...`, 'info');
        const keptGoing = await interruptibleSleep(remaining, (msLeft) => {
          setStatus('running', `Wait ${(msLeft / 1000).toFixed(0)}s (${state.batchDone}/${batchLimit})`);
        });
        if (!keptGoing) {
          await clearActiveRun();
          setStatus('idle', 'Stopped');
          addLog(`Stopped by user. Batch processed: ${state.batchDone}/${batchLimit}.`, 'warn');
          return;
        }
        setStatus('running', `Running (${state.batchDone}/${batchLimit})`);
      }

      while (!state.stopRequested && state.batchDone < batchLimit) {
        while (state.paused && !state.stopRequested) {
          await sleep(200);
        }
        if (state.stopRequested) break;

        if (!isGroupMembersPage()) {
          addLog('Left list page — returning to resume batch...', 'warn');
          await saveActiveRun(buildRunSnapshot({ groupSlug, membersUrl, mode, batchLimit, refreshEvery }));
          navigatingForResume = true;
          location.assign(membersUrl);
          return;
        }

        const preError = checkForBlockOrError();
        if (preError) {
          await clearActiveRun();
          setStatus('error', 'Blocked / Alert');
          const msg = `Stopped for safety — ${preError}`;
          addLog(msg, 'err');
          sendRemoteNotify(msg, 'err');
          break;
        }

        const skipSet = getSkipSet();
        const rows = findMemberRows();
        let nextEntry = null;

        for (const entry of rows) {
          if (!entry.name) continue;
          const entryKey = getEntryKey(entry);
          const nameKey = entry.name.toLowerCase();
          if (state.processedKeys.has(entryKey) || state.processedKeys.has(nameKey)) continue;

          if (isRecentlyDone(entryKey, entry.userId)) {
            state.processedKeys.add(entryKey);
            state.skippedCount++;
            addLog(`Skipped (recently done): ${entry.name}`, 'warn');
            renderUI();
            continue;
          }

          if (skipSet.has(nameKey) || isAdminOrModeratorRow(entry.row)) {
            state.processedKeys.add(entryKey);
            state.skippedCount++;
            addLog(`Skipped (admin/skip list): ${entry.name}`, 'warn');
            renderUI();
            continue;
          }

          nextEntry = entry;
          break;
        }

        if (!nextEntry) {
          if (emptyScrollRetries >= 3) {
            await clearActiveRun();
            setStatus('done', 'Finished');
            const msg = `No more unprocessed members loaded after scrolling. Session done: ${state.processedCount}.`;
            addLog('No more unprocessed members loaded after scrolling. Reload page to verify count.', 'ok');
            sendRemoteNotify(msg, 'ok');
            break;
          }
          emptyScrollRetries++;
          addLog(`Scrolling down to load more members (${emptyScrollRetries}/3)...`, 'info');
          window.scrollBy({ top: 700, behavior: 'smooth' });
          const keptGoing = await interruptibleSleep(2200);
          if (!keptGoing) break;
          continue;
        }

        emptyScrollRetries = 0;
        const entryKey = getEntryKey(nextEntry);
        const beforeConfirm = async () => {
          await saveActiveRun(buildRunSnapshot({
            groupSlug,
            membersUrl,
            mode,
            batchLimit,
            refreshEvery,
            inFlightMember: { name: nextEntry.name, key: entryKey, userId: nextEntry.userId }
          }));
        };

        let result;
        if (mode === 'graphql_direct') {
          result = await processRowGraphqlDirect(nextEntry);
        } else if (mode === 'row_ban') {
          result = await processRowActionMenu(nextEntry, 'Ban from group', true, beforeConfirm);
        } else if (mode === 'row_remove') {
          result = await processRowActionMenu(nextEntry, 'Remove member', false, beforeConfirm);
        } else {
          result = await processRowHovercardRemove(nextEntry, beforeConfirm);
        }

        if (state.stopRequested) break;

        const postError = checkForBlockOrError();
        if (postError) {
          await clearActiveRun();
          setStatus('error', 'Blocked / Alert');
          const msg = `Stopped for safety — ${postError}`;
          addLog(msg, 'err');
          sendRemoteNotify(msg, 'err');
          break;
        }

        if (result.ok) {
          state.processedKeys.add(entryKey);
          await markRecentDone(entryKey, nextEntry.userId);
          state.processedCount++;
          state.batchDone++;
          state.serialSinceRefresh++;
          state.failedStreak = 0;

          const redirected = !isGroupMembersPage();
          const verb = mode === 'row_ban' ? 'Banned' : (mode === 'graphql_direct' ? 'GQL' : 'Removed');
          const useRefreshCycle = mode !== 'graphql_direct' && refreshEvery > 0;
          const setLabel = useRefreshCycle ? `, set ${state.serialSinceRefresh}/${refreshEvery}` : '';
          addLog(
            `${verb} (${state.batchDone}/${batchLimit}${setLabel}): ${nextEntry.name}${redirected ? ' (FB redirected)' : ''}`,
            'ok'
          );

          const hitRefreshCycle = useRefreshCycle && state.serialSinceRefresh >= refreshEvery;
          const batchFinished = state.batchDone >= batchLimit;

          if (batchFinished) {
            state.serialSinceRefresh = 0;
            await clearActiveRun();
            setStatus('done', `Batch done (${state.batchDone}/${batchLimit})`);
            const doneMsg = `Batch complete: ${state.batchDone}/${batchLimit} ${verb.toLowerCase()}. (Session total: ${state.processedCount}, Skipped: ${state.skippedCount})`;
            addLog(`Batch complete (${state.batchDone}/${batchLimit}).`, 'ok');
            sendRemoteNotify(doneMsg, 'ok');

            if (hitRefreshCycle) {
              addLog(`${refreshEvery} serial actions done — hard refreshing page...`, 'info');
              await saveLastSummary(groupSlug, 'done', `Batch done (${state.batchDone}/${batchLimit})`);
              navigatingForResume = true;
              location.reload();
              return;
            }
            if (redirected) {
              addLog('Returning to People page...', 'info');
              await saveLastSummary(groupSlug, 'done', `Batch done (${state.batchDone}/${batchLimit})`);
              navigatingForResume = true;
              location.assign(membersUrl);
              return;
            }
            break;
          }

          if (mode === 'graphql_direct' && state.batchDone % 5 === 0) {
            sendRemoteNotify(`Progress: ${state.batchDone}/${batchLimit} (last: ${nextEntry.name})`, 'info');
          }

          const delayMs = Math.round((minDelaySec + Math.random() * (maxDelaySec - minDelaySec)) * 1000);
          const nextActionAt = Date.now() + delayMs;

          if (hitRefreshCycle) {
            state.serialSinceRefresh = 0;
            state.processedKeys.clear();
            const refMsg = `Done ${state.batchDone}/${batchLimit} (set of ${refreshEvery}) — hard refreshing page...`;
            addLog(`Completed ${refreshEvery} serially — hard refreshing page...`, 'info');
            sendRemoteNotify(refMsg, 'info');
            await saveActiveRun(buildRunSnapshot({
              groupSlug,
              membersUrl,
              mode,
              batchLimit,
              refreshEvery,
              serialSinceRefresh: 0,
              processedKeys: [],
              nextActionAt,
              inFlightMember: null
            }));
            navigatingForResume = true;
            location.reload();
            return;
          }

          if (mode !== 'graphql_direct' && (redirected || mode === 'hovercard_remove')) {
            addLog(
              redirected
                ? `FB redirected URL — returning to list (next in ${(delayMs / 1000).toFixed(1)}s)...`
                : `Refreshing list for next member (wait ${(delayMs / 1000).toFixed(1)}s)...`,
              'info'
            );
            await saveActiveRun(buildRunSnapshot({
              groupSlug,
              membersUrl,
              mode,
              batchLimit,
              refreshEvery,
              nextActionAt,
              inFlightMember: null
            }));
            navigatingForResume = true;
            location.assign(membersUrl);
            return;
          }

          await saveActiveRun(buildRunSnapshot({
            groupSlug,
            membersUrl,
            mode,
            batchLimit,
            refreshEvery,
            nextActionAt,
            inFlightMember: null
          }));
          addLog(`Waiting ${(delayMs / 1000).toFixed(1)}s...`, 'info');
          const keptGoing = await interruptibleSleep(delayMs, (msLeft) => {
            setStatus('running', `Wait ${(msLeft / 1000).toFixed(0)}s (${state.batchDone}/${batchLimit})`);
          });
          if (!keptGoing) break;
          setStatus('running', `Running (${state.batchDone}/${batchLimit})`);
        } else {
          if (result.skipOnly) {
            state.processedKeys.add(entryKey);
            state.skippedCount++;
            addLog(`Skipped: ${result.reason}`, 'warn');
            renderUI();
            continue;
          }

          if (result.fatal) {
            await clearActiveRun();
            setStatus('error', 'Safety Stop');
            addLog(result.reason, 'err');
            sendRemoteNotify(`Safety stop — ${result.reason}`, 'err');
            break;
          }

          if (!isGroupMembersPage()) {
            state.failedStreak++;
            addLog(`Redirected mid-action (${state.failedStreak}/3): ${result.reason}`, 'warn');
            if (state.failedStreak >= 3) {
              await clearActiveRun();
              setStatus('error', 'Stopped (3 fails)');
              addLog('Stopped after 3 consecutive failures. Please inspect the page.', 'err');
              sendRemoteNotify(`Stopped after 3 consecutive failures. Last: ${result.reason}`, 'err');
              break;
            }
            await saveActiveRun(buildRunSnapshot({
              groupSlug,
              membersUrl,
              mode,
              batchLimit,
              refreshEvery,
              nextActionAt: Date.now() + 2000,
              inFlightMember: null
            }));
            navigatingForResume = true;
            location.assign(membersUrl);
            return;
          }

          state.failedStreak++;
          addLog(`Failed (${state.failedStreak}/3): ${result.reason}`, 'err');
          state.processedKeys.add(entryKey);
          await saveActiveRun(buildRunSnapshot({
            groupSlug,
            membersUrl,
            mode,
            batchLimit,
            refreshEvery,
            inFlightMember: null
          }));

          if (state.failedStreak >= 3) {
            await clearActiveRun();
            setStatus('error', 'Stopped (3 fails)');
            addLog('Stopped after 3 consecutive failures. Please inspect the page.', 'err');
            sendRemoteNotify(`Stopped after 3 consecutive failures. Last: ${result.reason}`, 'err');
            break;
          }
        }
      }

      if (state.stopRequested && state.status !== 'error') {
        await clearActiveRun();
        setStatus('idle', 'Stopped');
        const msg = `Stopped by user. Batch processed: ${state.batchDone}/${batchLimit}.`;
        addLog(msg, 'warn');
        sendRemoteNotify(msg, 'warn');
      }
    } finally {
      if (!navigatingForResume) {
        state.running = false;
        state.paused = false;
        state.stopRequested = false;
        renderUI();
      }
    }
  }

  function createPanel() {
    const root = document.createElement('div');
    root.className = 'fbgmm-root';
    root.id = 'fbgmm-root';

    root.innerHTML = `
      <button type="button" class="fbgmm-pill" id="fbgmm-pill" style="display:none;">
        <span class="fbgmm-pill-dot" id="fbgmm-pill-dot"></span>
        <span id="fbgmm-pill-text">FB Manager</span>
      </button>

      <div class="fbgmm-panel" id="fbgmm-panel">
        <div class="fbgmm-header" id="fbgmm-header">
          <div class="fbgmm-title">
            <span>FB Group Member Manager</span>
          </div>
          <div class="fbgmm-header-actions">
            <button type="button" class="fbgmm-icon-btn" id="fbgmm-dock-btn" title="Switch left/right side">⇄</button>
            <button type="button" class="fbgmm-icon-btn" id="fbgmm-min-btn" title="Minimize panel">–</button>
          </div>
        </div>

        <div class="fbgmm-body">
          <div class="fbgmm-status-row">
            <span class="fbgmm-status-pill" id="fbgmm-status-pill">Idle</span>
            <span class="fbgmm-fb-count" id="fbgmm-fb-count"></span>
          </div>

          <div class="fbgmm-notice" id="fbgmm-wrong-page" style="display:none;">
            Open any group's <strong>People / Members</strong> page to start.
            <button type="button" class="fbgmm-btn fbgmm-btn-primary" id="fbgmm-open-members" style="width:100%;margin-top:6px;">Open People List</button>
          </div>

          <div class="fbgmm-stats">
            <div class="fbgmm-stat">
              <div class="fbgmm-stat-val" id="fbgmm-stat-visible">0</div>
              <div class="fbgmm-stat-label">Rows Loaded</div>
            </div>
            <div class="fbgmm-stat">
              <div class="fbgmm-stat-val" id="fbgmm-stat-done">0</div>
              <div class="fbgmm-stat-label">Processed</div>
            </div>
            <div class="fbgmm-stat">
              <div class="fbgmm-stat-val" id="fbgmm-stat-skipped">0</div>
              <div class="fbgmm-stat-label">Skipped</div>
            </div>
          </div>

          <div class="fbgmm-field">
            <label class="fbgmm-label" for="fbgmm-mode">Action Mode</label>
            <select class="fbgmm-select" id="fbgmm-mode">
              <option value="row_ban">3-dot → Ban from group (Default)</option>
              <option value="row_remove">3-dot → Remove member</option>
              <option value="hovercard_remove">Hovercard → Remove member</option>
              <option value="graphql_direct">Direct GraphQL (Silent — No Popup/Reload)</option>
            </select>
          </div>

          <div class="fbgmm-warning" id="fbgmm-ban-warning" style="display:none;">
            Banning prevents members from finding, seeing, or rejoining this group.
          </div>

          <div class="fbgmm-gql-box" id="fbgmm-gql-box">
            <span class="fbgmm-gql-text" id="fbgmm-gql-text">GQL: Ban/remove 1 member once to auto-capture</span>
            <button type="button" class="fbgmm-gql-clear" id="fbgmm-gql-clear" style="display:none;">Clear</button>
          </div>

          <div class="fbgmm-row">
            <div class="fbgmm-field">
              <label class="fbgmm-label" for="fbgmm-limit">Batch Limit</label>
              <input class="fbgmm-input" id="fbgmm-limit" type="number" min="1" max="500" />
            </div>
            <div class="fbgmm-field">
              <label class="fbgmm-label" for="fbgmm-refresh-every">Refresh Every (0=off)</label>
              <input class="fbgmm-input" id="fbgmm-refresh-every" type="number" min="0" max="100" />
            </div>
            <div class="fbgmm-field">
              <label class="fbgmm-label" for="fbgmm-min-delay">Min (sec)</label>
              <input class="fbgmm-input" id="fbgmm-min-delay" type="number" min="1" max="120" />
            </div>
            <div class="fbgmm-field">
              <label class="fbgmm-label" for="fbgmm-max-delay">Max (sec)</label>
              <input class="fbgmm-input" id="fbgmm-max-delay" type="number" min="1" max="180" />
            </div>
          </div>

          <div class="fbgmm-checks" id="fbgmm-ban-checks" style="display:none;">
            <label class="fbgmm-check">
              <input type="checkbox" id="fbgmm-del-activity" />
              <span>Delete recent activity (last 7 days)</span>
            </label>
            <label class="fbgmm-check">
              <input type="checkbox" id="fbgmm-ban-future" />
              <span>Ban future profiles too</span>
            </label>
          </div>

          <div class="fbgmm-field">
            <label class="fbgmm-label" for="fbgmm-skip">Skip Names (this group, one per line)</label>
            <textarea class="fbgmm-textarea" id="fbgmm-skip" placeholder="Admins / pages to never touch"></textarea>
          </div>

          <div class="fbgmm-actions">
            <button type="button" class="fbgmm-btn fbgmm-btn-secondary" id="fbgmm-test-btn">Test 1 Member</button>
            <button type="button" class="fbgmm-btn fbgmm-btn-primary" id="fbgmm-start-btn">Start Batch</button>
            <button type="button" class="fbgmm-btn fbgmm-btn-warning" id="fbgmm-pause-btn" disabled>Pause</button>
            <button type="button" class="fbgmm-btn fbgmm-btn-stop" id="fbgmm-stop-btn" disabled>Stop</button>
            <button type="button" class="fbgmm-btn fbgmm-btn-secondary fbgmm-btn-full" id="fbgmm-reload-btn">Reload Page (Verify Count)</button>
          </div>

          <details class="fbgmm-remote" id="fbgmm-remote-details">
            <summary>
              <span>Telegram Remote</span>
              <span class="fbgmm-remote-badge" id="fbgmm-remote-badge">Off</span>
            </summary>
            <div class="fbgmm-remote-body">
              <label class="fbgmm-check">
                <input type="checkbox" id="fbgmm-remote-enabled" />
                <span>Enable Telegram remote control</span>
              </label>
              <div class="fbgmm-field">
                <label class="fbgmm-label" for="fbgmm-remote-mode">Connection Mode</label>
                <select class="fbgmm-select" id="fbgmm-remote-mode">
                  <option value="direct">Direct Bot API (No Python needed)</option>
                  <option value="bridge">Local Python Bridge (Optional)</option>
                </select>
              </div>
              <div id="fbgmm-tg-direct-fields" style="display:flex;flex-direction:column;gap:6px;">
                <div class="fbgmm-field">
                  <label class="fbgmm-label" for="fbgmm-tg-token">Bot Token (from @BotFather)</label>
                  <input class="fbgmm-input" id="fbgmm-tg-token" type="password" placeholder="123456:ABC-DEF..." />
                </div>
                <div class="fbgmm-field">
                  <label class="fbgmm-label" for="fbgmm-tg-chat-id">Your Chat ID</label>
                  <input class="fbgmm-input" id="fbgmm-tg-chat-id" type="text" placeholder="Send /start to bot, then Detect ID" />
                </div>
                <div class="fbgmm-remote-btns">
                  <button type="button" class="fbgmm-btn fbgmm-btn-secondary" id="fbgmm-tg-detect">Detect ID</button>
                  <button type="button" class="fbgmm-btn fbgmm-btn-primary" id="fbgmm-tg-test">Test Msg</button>
                </div>
              </div>
              <div id="fbgmm-tg-bridge-fields" class="fbgmm-remote-grid" style="display:none;">
                <div class="fbgmm-field">
                  <label class="fbgmm-label" for="fbgmm-remote-port">Port</label>
                  <input class="fbgmm-input" id="fbgmm-remote-port" type="number" min="1" max="65535" />
                </div>
                <div class="fbgmm-field">
                  <label class="fbgmm-label" for="fbgmm-remote-secret">Secret (optional)</label>
                  <input class="fbgmm-input" id="fbgmm-remote-secret" type="password" placeholder="Match BRIDGE_SECRET" />
                </div>
              </div>
              <div class="fbgmm-remote-hint" id="fbgmm-remote-hint"></div>
            </div>
          </details>

          <div class="fbgmm-log-header">
            <span class="fbgmm-label">Activity Log</span>
            <button type="button" class="fbgmm-log-clear" id="fbgmm-clear-log">Clear</button>
          </div>
          <div class="fbgmm-log" id="fbgmm-log"></div>
        </div>

        <div class="fbgmm-footer">
          <div class="fbgmm-footer-brand">
            Built by <a href="https://udvabonlabs.com/" target="_blank" rel="noopener noreferrer">Udvabon Labs</a>
          </div>
          <div class="fbgmm-footer-links">
            <a class="fbgmm-footer-link" href="https://udvabonlabs.com/" target="_blank" rel="noopener noreferrer">Website</a>
            <span>·</span>
            <a class="fbgmm-footer-link" href="https://github.com/udvabonlabs" target="_blank" rel="noopener noreferrer">GitHub</a>
            <span>·</span>
            <a class="fbgmm-footer-link" href="https://api.whatsapp.com/send/?phone=8801629920366&text&type=phone_number&app_absent=0" target="_blank" rel="noopener noreferrer">WhatsApp</a>
            <span>·</span>
            <a class="fbgmm-footer-link" href="https://www.facebook.com/udvabonlabs" target="_blank" rel="noopener noreferrer">Facebook</a>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(root);

    dom.root = root;
    dom.pill = root.querySelector('#fbgmm-pill');
    dom.pillDot = root.querySelector('#fbgmm-pill-dot');
    dom.pillText = root.querySelector('#fbgmm-pill-text');
    dom.panel = root.querySelector('#fbgmm-panel');
    dom.header = root.querySelector('#fbgmm-header');
    dom.dockBtn = root.querySelector('#fbgmm-dock-btn');
    dom.minBtn = root.querySelector('#fbgmm-min-btn');
    dom.statusPill = root.querySelector('#fbgmm-status-pill');
    dom.fbCount = root.querySelector('#fbgmm-fb-count');
    dom.wrongPage = root.querySelector('#fbgmm-wrong-page');
    dom.openMembers = root.querySelector('#fbgmm-open-members');
    dom.statVisible = root.querySelector('#fbgmm-stat-visible');
    dom.statDone = root.querySelector('#fbgmm-stat-done');
    dom.statSkipped = root.querySelector('#fbgmm-stat-skipped');
    dom.mode = root.querySelector('#fbgmm-mode');
    dom.banWarning = root.querySelector('#fbgmm-ban-warning');
    dom.banChecks = root.querySelector('#fbgmm-ban-checks');
    dom.gqlBox = root.querySelector('#fbgmm-gql-box');
    dom.gqlText = root.querySelector('#fbgmm-gql-text');
    dom.gqlClear = root.querySelector('#fbgmm-gql-clear');
    dom.limit = root.querySelector('#fbgmm-limit');
    dom.refreshEvery = root.querySelector('#fbgmm-refresh-every');
    dom.minDelay = root.querySelector('#fbgmm-min-delay');
    dom.maxDelay = root.querySelector('#fbgmm-max-delay');
    dom.delActivity = root.querySelector('#fbgmm-del-activity');
    dom.banFuture = root.querySelector('#fbgmm-ban-future');
    dom.skip = root.querySelector('#fbgmm-skip');
    dom.testBtn = root.querySelector('#fbgmm-test-btn');
    dom.startBtn = root.querySelector('#fbgmm-start-btn');
    dom.pauseBtn = root.querySelector('#fbgmm-pause-btn');
    dom.stopBtn = root.querySelector('#fbgmm-stop-btn');
    dom.reloadBtn = root.querySelector('#fbgmm-reload-btn');
    dom.remoteBadge = root.querySelector('#fbgmm-remote-badge');
    dom.remoteEnabled = root.querySelector('#fbgmm-remote-enabled');
    dom.remoteMode = root.querySelector('#fbgmm-remote-mode');
    dom.tgDirectFields = root.querySelector('#fbgmm-tg-direct-fields');
    dom.tgBridgeFields = root.querySelector('#fbgmm-tg-bridge-fields');
    dom.tgToken = root.querySelector('#fbgmm-tg-token');
    dom.tgChatId = root.querySelector('#fbgmm-tg-chat-id');
    dom.tgDetectBtn = root.querySelector('#fbgmm-tg-detect');
    dom.tgTestBtn = root.querySelector('#fbgmm-tg-test');
    dom.remotePort = root.querySelector('#fbgmm-remote-port');
    dom.remoteSecret = root.querySelector('#fbgmm-remote-secret');
    dom.remoteHint = root.querySelector('#fbgmm-remote-hint');
    dom.clearLog = root.querySelector('#fbgmm-clear-log');
    dom.log = root.querySelector('#fbgmm-log');

    dom.mode.value = state.settings.mode || 'row_ban';
    dom.limit.value = String(state.settings.batchLimit);
    dom.refreshEvery.value = String(state.settings.refreshEvery);
    dom.minDelay.value = String(state.settings.minDelaySec);
    dom.maxDelay.value = String(state.settings.maxDelaySec);
    dom.delActivity.checked = Boolean(state.settings.deleteRecentActivity);
    dom.banFuture.checked = Boolean(state.settings.banFutureProfiles);
    dom.skip.value = getCurrentSkipNames();
    dom.remoteEnabled.checked = Boolean(state.settings.remoteEnabled);
    dom.remoteMode.value = state.settings.remoteMode || 'direct';
    dom.tgToken.value = state.settings.tgBotToken || '';
    dom.tgChatId.value = state.settings.tgChatId || '';
    dom.remotePort.value = String(state.settings.remotePort || 8787);
    dom.remoteSecret.value = state.settings.remoteSecret || '';

    dom.minBtn.addEventListener('click', () => {
      saveSettings({ minimized: true });
      renderUI();
    });

    dom.pill.addEventListener('click', () => {
      saveSettings({ minimized: false, panelHidden: false });
      renderUI();
    });

    dom.dockBtn.addEventListener('click', () => {
      saveSettings({ dockLeft: !state.settings.dockLeft });
      renderUI();
    });

    dom.openMembers.addEventListener('click', () => {
      const url = getMembersUrl() || DEFAULT_GROUPS_URL;
      location.href = url;
    });

    dom.mode.addEventListener('change', () => {
      saveSettings({ mode: dom.mode.value });
      renderUI();
    });

    dom.gqlClear.addEventListener('click', async () => {
      await clearGraphqlTemplate();
      addLog('Cleared saved GraphQL template for this group.', 'info');
      renderUI();
    });

    dom.limit.addEventListener('change', () => {
      const val = Math.min(500, Math.max(1, parseInt(dom.limit.value, 10) || 50));
      dom.limit.value = String(val);
      saveSettings({ batchLimit: val });
    });

    dom.refreshEvery.addEventListener('change', () => {
      const parsed = parseInt(dom.refreshEvery.value, 10);
      const val = Number.isNaN(parsed) ? 5 : Math.min(100, Math.max(0, parsed));
      dom.refreshEvery.value = String(val);
      saveSettings({ refreshEvery: val });
    });

    dom.minDelay.addEventListener('change', () => {
      const val = Math.min(120, Math.max(1, parseInt(dom.minDelay.value, 10) || 3));
      dom.minDelay.value = String(val);
      const maxVal = Math.max(val, Number(state.settings.maxDelaySec) || 6);
      dom.maxDelay.value = String(maxVal);
      saveSettings({ minDelaySec: val, maxDelaySec: maxVal });
    });

    dom.maxDelay.addEventListener('change', () => {
      const minVal = Math.max(1, Number(state.settings.minDelaySec) || 3);
      const val = Math.min(180, Math.max(minVal, parseInt(dom.maxDelay.value, 10) || 6));
      dom.maxDelay.value = String(val);
      saveSettings({ maxDelaySec: val });
    });

    dom.delActivity.addEventListener('change', () => {
      saveSettings({ deleteRecentActivity: dom.delActivity.checked });
    });

    dom.banFuture.addEventListener('change', () => {
      saveSettings({ banFutureProfiles: dom.banFuture.checked });
    });

    dom.skip.addEventListener('change', () => {
      const slug = getGroupSlug();
      if (slug) {
        const nextMap = { ...(state.settings.skipNamesByGroup && typeof state.settings.skipNamesByGroup === 'object' ? state.settings.skipNamesByGroup : {}) };
        nextMap[slug] = dom.skip.value;
        saveSettings({ skipNamesByGroup: nextMap });
      } else {
        saveSettings({ skipNames: dom.skip.value });
      }
    });

    dom.testBtn.addEventListener('click', () => {
      state.processedCount = 0;
      state.skippedCount = 0;
      state.processedKeys.clear();
      runLoop(1);
    });

    dom.startBtn.addEventListener('click', () => {
      runLoop(null);
    });

    dom.pauseBtn.addEventListener('click', async () => {
      if (!state.running) return;
      state.paused = !state.paused;
      if (state.paused) {
        setStatus('paused', `Paused (${state.batchDone}/${state.effectiveLimit})`);
        addLog('Paused.', 'warn');
      } else {
        setStatus('running', `Running (${state.batchDone}/${state.effectiveLimit})`);
        addLog('Resumed.', 'info');
      }
      if (state.activeRun) {
        await saveActiveRun({ ...state.activeRun, paused: state.paused });
      }
    });

    dom.stopBtn.addEventListener('click', async () => {
      if (!state.running && !state.activeRun) return;
      state.stopRequested = true;
      state.paused = false;
      await clearActiveRun();
      setStatus('idle', 'Stopped');
      addLog('Stopping...', 'warn');
    });

    dom.reloadBtn.addEventListener('click', () => {
      location.reload();
    });

    dom.remoteEnabled.addEventListener('change', () => {
      saveSettings({ remoteEnabled: dom.remoteEnabled.checked });
      state.remoteStatus = dom.remoteEnabled.checked ? 'setup' : 'off';
      state.remoteHint = '';
      renderUI();
    });

    dom.remoteMode.addEventListener('change', () => {
      saveSettings({ remoteMode: dom.remoteMode.value });
      state.remoteStatus = state.settings.remoteEnabled ? 'setup' : 'off';
      state.remoteHint = '';
      renderUI();
    });

    dom.tgToken.addEventListener('change', () => {
      saveSettings({ tgBotToken: dom.tgToken.value.trim() });
      state.remoteHint = '';
      renderUI();
    });

    dom.tgChatId.addEventListener('change', () => {
      saveSettings({ tgChatId: dom.tgChatId.value.trim() });
      state.remoteHint = '';
      renderUI();
    });

    dom.tgDetectBtn.addEventListener('click', () => {
      const token = dom.tgToken.value.trim();
      saveSettings({ tgBotToken: token });
      state.remoteHint = 'Checking Telegram updates...';
      renderUI();
      chrome.runtime.sendMessage({ type: 'TG_DETECT_CHAT_ID', botToken: token }, (res) => {
        if (chrome.runtime.lastError || !res) {
          state.remoteHint = 'Could not reach extension service worker.';
        } else if (res.ok && res.chatId) {
          dom.tgChatId.value = res.chatId;
          saveSettings({ tgBotToken: token, tgChatId: res.chatId, remoteMode: 'direct', remoteEnabled: true });
          dom.remoteEnabled.checked = true;
          dom.remoteMode.value = 'direct';
          state.remoteStatus = 'online';
          state.remoteHint = `Detected Chat ID: ${res.chatId}${res.botUsername ? ` (@${res.botUsername})` : ''}`;
          addLog(`Telegram linked: Chat ID ${res.chatId}`, 'ok');
        } else {
          state.remoteHint = res.error || 'No messages found yet. Send /start to your bot first.';
        }
        renderUI();
      });
    });

    dom.tgTestBtn.addEventListener('click', () => {
      const token = dom.tgToken.value.trim();
      const chatId = dom.tgChatId.value.trim();
      saveSettings({ tgBotToken: token, tgChatId: chatId });
      state.remoteHint = 'Sending test message...';
      renderUI();
      chrome.runtime.sendMessage({ type: 'TG_TEST', botToken: token, chatId }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          state.remoteHint = (res && res.error) ? `Failed: ${res.error}` : 'Failed to send test message.';
        } else {
          state.remoteHint = 'Test message sent! Check your Telegram.';
        }
        renderUI();
      });
    });

    dom.remotePort.addEventListener('change', () => {
      const val = Math.min(65535, Math.max(1, parseInt(dom.remotePort.value, 10) || 8787));
      dom.remotePort.value = String(val);
      saveSettings({ remotePort: val });
    });

    dom.remoteSecret.addEventListener('change', () => {
      saveSettings({ remoteSecret: dom.remoteSecret.value.trim() });
    });

    dom.clearLog.addEventListener('click', () => {
      state.logs = [];
      renderLog();
    });

    renderUI();
  }

  function renderLog() {
    if (!dom.log) return;
    dom.log.innerHTML = '';
    for (const item of state.logs) {
      const div = document.createElement('div');
      div.className = `fbgmm-log-line is-${item.level}`;
      div.textContent = `[${item.ts}] ${item.message}`;
      dom.log.appendChild(div);
    }
    dom.log.scrollTop = dom.log.scrollHeight;
  }

  function renderUI() {
    if (!dom.root) return;

    dom.root.classList.toggle('fbgmm-dock-left', Boolean(state.settings.dockLeft));
    dom.root.classList.toggle('fbgmm-hidden', Boolean(state.settings.panelHidden));

    dom.panel.style.display = state.settings.minimized ? 'none' : 'flex';
    dom.pill.style.display = state.settings.minimized ? 'inline-flex' : 'none';

    const mode = state.settings.mode || 'row_ban';
    const isBanMode = mode === 'row_ban';
    dom.header.classList.toggle('is-ban', isBanMode);
    dom.banWarning.style.display = isBanMode ? 'block' : 'none';
    dom.banChecks.style.display = isBanMode ? 'flex' : 'none';
    dom.startBtn.className = `fbgmm-btn ${isBanMode ? 'fbgmm-btn-danger' : 'fbgmm-btn-primary'}`;

    const statusClass =
      state.status === 'running' ? 'is-running' :
      state.status === 'paused' ? 'is-paused' :
      state.status === 'error' ? 'is-error' :
      state.status === 'done' ? 'is-done' : '';

    dom.statusPill.className = `fbgmm-status-pill ${statusClass}`.trim();
    dom.statusPill.textContent = state.statusText;

    dom.pillDot.className = `fbgmm-pill-dot ${statusClass}`.trim();
    dom.pillText.textContent = state.running
      ? `FB Manager (${state.processedCount})`
      : 'FB Manager';

    const onMembers = isGroupMembersPage();
    dom.wrongPage.style.display = onMembers ? 'none' : 'block';
    dom.fbCount.textContent = onMembers ? getFacebookMemberCountText() : '';

    dom.statVisible.textContent = onMembers ? String(findMemberRows().length) : '0';
    dom.statDone.textContent = String(state.processedCount);
    dom.statSkipped.textContent = String(state.skippedCount);

    if (dom.gqlBox && dom.gqlText && dom.gqlClear) {
      if (state.graphqlTemplate && state.graphqlTemplate.friendlyName) {
        dom.gqlBox.className = 'fbgmm-gql-box is-ready';
        dom.gqlText.textContent = `GQL Ready: ${state.graphqlTemplate.friendlyName}`;
        dom.gqlText.title = `${state.graphqlTemplate.friendlyName} (doc_id: ${state.graphqlTemplate.docId})`;
        dom.gqlClear.style.display = 'inline-block';
      } else {
        dom.gqlBox.className = 'fbgmm-gql-box';
        dom.gqlText.textContent = 'GQL: Ban/remove 1 member once to auto-capture';
        dom.gqlText.title = 'Run Test 1 Member in a UI mode (or manually ban/remove 1 member once) to auto-capture Facebook\'s live mutation template.';
        dom.gqlClear.style.display = 'none';
      }
    }

    const disableInputs = state.running;
    dom.mode.disabled = disableInputs;
    dom.limit.disabled = disableInputs;
    dom.refreshEvery.disabled = disableInputs;
    dom.minDelay.disabled = disableInputs;
    dom.maxDelay.disabled = disableInputs;
    dom.delActivity.disabled = disableInputs;
    dom.banFuture.disabled = disableInputs;
    dom.skip.disabled = disableInputs;

    dom.testBtn.disabled = state.running || !onMembers;
    dom.startBtn.disabled = state.running || !onMembers;
    dom.pauseBtn.disabled = !state.running;
    dom.pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
    dom.stopBtn.disabled = !state.running && !state.activeRun;

    if (dom.tgDirectFields && dom.tgBridgeFields) {
      const isDirect = (state.settings.remoteMode || 'direct') === 'direct';
      dom.tgDirectFields.style.display = isDirect ? 'flex' : 'none';
      dom.tgBridgeFields.style.display = isDirect ? 'none' : 'grid';
    }

    if (dom.remoteHint) dom.remoteHint.textContent = state.remoteHint || '';

    if (dom.remoteBadge) {
      if (!state.settings.remoteEnabled) {
        dom.remoteBadge.className = 'fbgmm-remote-badge';
        dom.remoteBadge.textContent = 'Off';
      } else if (state.remoteStatus === 'online') {
        dom.remoteBadge.className = 'fbgmm-remote-badge is-online';
        dom.remoteBadge.textContent = 'Connected';
      } else if (state.remoteStatus === 'conflict') {
        dom.remoteBadge.className = 'fbgmm-remote-badge is-warn';
        dom.remoteBadge.textContent = '409 Conflict';
      } else if (state.remoteStatus === 'setup') {
        dom.remoteBadge.className = 'fbgmm-remote-badge is-warn';
        dom.remoteBadge.textContent = 'Setup';
      } else {
        dom.remoteBadge.className = 'fbgmm-remote-badge is-offline';
        dom.remoteBadge.textContent = 'Offline';
      }
    }
  }

  function startSpaWatcher() {
    let lastSlug = getGroupSlug();
    setInterval(async () => {
      if (location.href !== state.currentUrl) {
        state.currentUrl = location.href;
        const nextSlug = getGroupSlug();
        if (!state.running) {
          state.processedKeys.clear();
          state.failedStreak = 0;
        }
        if (nextSlug && nextSlug !== lastSlug) {
          lastSlug = nextSlug;
          if (dom.skip) dom.skip.value = getCurrentSkipNames();
          await loadGraphqlTemplate();
          await loadRecentDone();
        }
        renderUI();
      } else if (!state.settings.minimized && !state.settings.panelHidden) {
        if (isGroupMembersPage()) {
          dom.statVisible.textContent = String(findMemberRows().length);
          const countTxt = getFacebookMemberCountText();
          if (countTxt) dom.fbCount.textContent = countTxt;
        }
      }
    }, 1500);

    window.addEventListener('popstate', () => {
      state.currentUrl = location.href;
      renderUI();
    });
  }

  function setupMessageListener() {
    try {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'GET_STATUS') {
          sendResponse({
            ok: true,
            onMembersPage: isGroupMembersPage(),
            membersUrl: getMembersUrl(),
            mode: state.settings.mode,
            fbCountText: isGroupMembersPage() ? getFacebookMemberCountText() : '',
            running: state.running,
            paused: state.paused,
            status: state.status,
            statusText: state.statusText,
            processedCount: state.processedCount,
            skippedCount: state.skippedCount,
            visibleRows: isGroupMembersPage() ? findMemberRows().length : 0,
            minimized: Boolean(state.settings.minimized),
            panelHidden: Boolean(state.settings.panelHidden)
          });
          return true;
        }
        if (msg.type === 'TOGGLE_PANEL') {
          if (state.settings.panelHidden || state.settings.minimized) {
            saveSettings({ panelHidden: false, minimized: false });
          } else {
            saveSettings({ minimized: true });
          }
          renderUI();
          sendResponse({ ok: true, minimized: state.settings.minimized, panelHidden: state.settings.panelHidden });
          return true;
        }
        if (msg.type === 'NAVIGATE_MEMBERS') {
          const url = getMembersUrl() || DEFAULT_GROUPS_URL;
          location.href = url;
          sendResponse({ ok: true, url });
          return true;
        }
      });
    } catch { /* ignore */ }
  }

  function buildRemoteStatus() {
    const onMembers = isGroupMembersPage();
    return {
      groupSlug: getGroupSlug() || '',
      onMembersPage: onMembers,
      url: location.href,
      fbCountText: onMembers ? getFacebookMemberCountText() : '',
      status: state.status,
      statusText: state.statusText,
      running: state.running,
      paused: state.paused,
      processedCount: state.processedCount,
      skippedCount: state.skippedCount,
      batchDone: state.batchDone,
      effectiveLimit: state.effectiveLimit,
      visibleRows: onMembers ? findMemberRows().length : 0,
      mode: state.settings.mode || 'row_ban',
      graphqlReady: Boolean(state.graphqlTemplate),
      graphqlMutation: state.graphqlTemplate ? state.graphqlTemplate.friendlyName : '',
      refreshEvery: Number(state.settings.refreshEvery) || 0,
      minDelaySec: Number(state.settings.minDelaySec) || 3,
      maxDelaySec: Number(state.settings.maxDelaySec) || 6
    };
  }

  async function handleRemoteCommand(cmd) {
    if (!cmd || !cmd.type) return;
    const t = cmd.type;

    if (t === 'SET_MODE') {
      const valid = ['row_ban', 'row_remove', 'hovercard_remove', 'graphql_direct'];
      if (!valid.includes(cmd.mode)) return;
      saveSettings({ mode: cmd.mode });
      if (dom.mode) dom.mode.value = cmd.mode;
      renderUI();
      addLog(`Mode updated via Telegram: ${cmd.mode}`, 'info');
      sendRemoteNotify(`Mode set to ${cmd.mode}.`, 'ok');
      return;
    }

    if (t === 'START_BATCH') {
      if (state.running) {
        sendRemoteNotify('Already running a batch.', 'warn');
        return;
      }
      if (!isGroupMembersPage()) {
        const membersUrl = getMembersUrl();
        if (membersUrl) {
          const limit = cmd.limit != null ? Math.min(500, Math.max(1, Number(cmd.limit) || 50)) : Number(state.settings.batchLimit) || 50;
          state.batchDone = 0;
          state.serialSinceRefresh = 0;
          state.paused = false;
          state.effectiveLimit = limit;
          await saveActiveRun(buildRunSnapshot({
            groupSlug: getGroupSlug(),
            membersUrl,
            mode: state.settings.mode,
            batchLimit: limit,
            refreshEvery: Number(state.settings.refreshEvery) || 0,
            nextActionAt: 0,
            inFlightMember: null
          }));
          sendRemoteNotify(`Navigating to People page to start batch (${limit})...`, 'info');
          location.assign(membersUrl);
        } else {
          sendRemoteNotify('Active Facebook tab is not on a group page.', 'err');
        }
        return;
      }
      const limit = cmd.limit != null ? Math.min(500, Math.max(1, Number(cmd.limit) || 50)) : null;
      if (limit != null) {
        saveSettings({ batchLimit: limit });
        if (dom.limit) dom.limit.value = String(limit);
      }
      runLoop(limit);
      return;
    }

    if (t === 'TEST_ONE') {
      if (state.running) {
        sendRemoteNotify('Already running a batch. Stop first to test.', 'warn');
        return;
      }
      if (!isGroupMembersPage()) {
        sendRemoteNotify('Open the group People page first before testing.', 'warn');
        return;
      }
      state.processedCount = 0;
      state.skippedCount = 0;
      state.processedKeys.clear();
      runLoop(1);
      return;
    }

    if (t === 'PAUSE') {
      if (!state.running) {
        sendRemoteNotify('No active batch to pause.', 'warn');
        return;
      }
      state.paused = true;
      setStatus('paused', `Paused (${state.batchDone}/${state.effectiveLimit})`);
      addLog('Paused via Telegram.', 'warn');
      sendRemoteNotify(`Paused (${state.batchDone}/${state.effectiveLimit}).`, 'warn');
      if (state.activeRun) await saveActiveRun({ ...state.activeRun, paused: true });
      return;
    }

    if (t === 'RESUME') {
      if (!state.running || !state.paused) {
        sendRemoteNotify('No paused batch to resume.', 'warn');
        return;
      }
      state.paused = false;
      setStatus('running', `Running (${state.batchDone}/${state.effectiveLimit})`);
      addLog('Resumed via Telegram.', 'info');
      sendRemoteNotify(`Resumed (${state.batchDone}/${state.effectiveLimit}).`, 'info');
      if (state.activeRun) await saveActiveRun({ ...state.activeRun, paused: false });
      return;
    }

    if (t === 'STOP') {
      if (!state.running && !state.activeRun) {
        sendRemoteNotify('No active batch is running.', 'info');
        return;
      }
      state.stopRequested = true;
      state.paused = false;
      await clearActiveRun();
      setStatus('idle', 'Stopped');
      addLog('Stop requested via Telegram.', 'warn');
      sendRemoteNotify('Stopping active batch...', 'warn');
      return;
    }

    if (t === 'RELOAD') {
      sendRemoteNotify('Reloading page...', 'info');
      await sleep(250);
      location.reload();
      return;
    }

    if (t === 'SET_DELAY') {
      const minD = Math.min(180, Math.max(1, parseInt(cmd.min, 10) || 3));
      const maxD = Math.min(180, Math.max(minD, parseInt(cmd.max, 10) || minD));
      saveSettings({ minDelaySec: minD, maxDelaySec: maxD });
      if (dom.minDelay) dom.minDelay.value = String(minD);
      if (dom.maxDelay) dom.maxDelay.value = String(maxD);
      addLog(`Delay updated via Telegram: ${minD}-${maxD}s`, 'info');
      sendRemoteNotify(`Delay updated to ${minD}-${maxD}s.`, 'ok');
      return;
    }

    if (t === 'SET_REFRESH') {
      const val = Math.min(100, Math.max(0, parseInt(cmd.value, 10) || 0));
      saveSettings({ refreshEvery: val });
      if (dom.refreshEvery) dom.refreshEvery.value = String(val);
      addLog(`Refresh Every updated via Telegram: ${val}`, 'info');
      sendRemoteNotify(val === 0 ? 'Periodic hard refresh turned off.' : `Hard refresh set to every ${val} actions.`, 'ok');
    }
  }

  function startRemotePoller() {
    const applyBadge = (statusKey, hintText = null) => {
      if (hintText !== null) state.remoteHint = hintText;
      if (state.remoteStatus !== statusKey || hintText !== null) {
        state.remoteStatus = statusKey;
        if (dom.remoteBadge) {
          if (statusKey === 'off') {
            dom.remoteBadge.className = 'fbgmm-remote-badge';
            dom.remoteBadge.textContent = 'Off';
          } else if (statusKey === 'online') {
            dom.remoteBadge.className = 'fbgmm-remote-badge is-online';
            dom.remoteBadge.textContent = 'Connected';
          } else if (statusKey === 'conflict') {
            dom.remoteBadge.className = 'fbgmm-remote-badge is-warn';
            dom.remoteBadge.textContent = '409 Conflict';
          } else if (statusKey === 'setup') {
            dom.remoteBadge.className = 'fbgmm-remote-badge is-warn';
            dom.remoteBadge.textContent = 'Setup';
          } else {
            dom.remoteBadge.className = 'fbgmm-remote-badge is-offline';
            dom.remoteBadge.textContent = 'Offline';
          }
        }
        if (dom.remoteHint) dom.remoteHint.textContent = state.remoteHint || '';
      }
    };

    const pollOnce = () => {
      if (!state.settings.remoteEnabled) {
        if (state.remoteStatus !== 'off') applyBadge('off');
        return;
      }
      if (state.bridgePollInFlight) return;

      const remoteMode = state.settings.remoteMode || 'direct';
      let payload;
      if (remoteMode === 'direct') {
        if (!state.settings.tgBotToken || !state.settings.tgChatId) {
          applyBadge('setup', 'Enter Bot Token & Chat ID (or click Detect ID).');
          return;
        }
        payload = {
          type: 'TG_POLL',
          client: 'manager',
          botToken: state.settings.tgBotToken,
          chatId: state.settings.tgChatId,
          status: buildRemoteStatus()
        };
      } else {
        payload = {
          type: 'BRIDGE_POLL',
          client: 'manager',
          port: state.settings.remotePort || 8787,
          secret: state.settings.remoteSecret || '',
          status: buildRemoteStatus()
        };
      }

      state.bridgePollInFlight = true;
      try {
        chrome.runtime.sendMessage(payload, (res) => {
          state.bridgePollInFlight = false;
          if (chrome.runtime.lastError || !res || !res.ok) {
            if (res && res.error === 'conflict') {
              applyBadge('conflict', res.detail || 'HTTP 409: stop any other poller or use a fresh bot token.');
            } else if (res && res.error === 'auth') {
              applyBadge('offline', res.detail || 'Invalid Telegram bot token.');
            } else if (res && res.error === 'config') {
              applyBadge('setup', 'Enter Bot Token & Chat ID.');
            } else {
              applyBadge('offline', remoteMode === 'bridge' ? 'Bridge not running on 127.0.0.1' : '');
            }
            return;
          }
          applyBadge('online', '');
          if (Array.isArray(res.commands) && res.commands.length > 0) {
            for (const cmd of res.commands) {
              handleRemoteCommand(cmd);
            }
          }
        });
      } catch {
        state.bridgePollInFlight = false;
      }
    };

    pollOnce();
    setInterval(pollOnce, 3000);
  }

  async function maybeResumeActiveRun() {
    const groupSlug = getGroupSlug();
    const run = await loadActiveRun();

    if (!run || !run.active) {
      const summary = await loadAndConsumeLastSummary(groupSlug);
      if (summary) {
        state.processedCount = summary.processedCount || 0;
        state.skippedCount = summary.skippedCount || 0;
        state.batchDone = summary.batchDone || 0;
        state.effectiveLimit = summary.effectiveLimit || state.settings.batchLimit;
        state.logs = Array.isArray(summary.logs) ? summary.logs : [];
        setStatus(summary.status || 'done', summary.statusText || 'Batch done');
        renderLog();
        return;
      }
      addLog('Ready. Pick a mode and click "Test 1 Member" first.', 'info');
      return;
    }

    const expired = Date.now() - (run.updatedAt || 0) > ACTIVE_RUN_TTL_MS;
    if (expired || run.groupSlug !== groupSlug) {
      await clearActiveRun();
      addLog('Ready. Pick a mode and click "Test 1 Member" first.', 'info');
      return;
    }

    state.activeRun = run;
    state.processedCount = Number(run.processedCount) || 0;
    state.skippedCount = Number(run.skippedCount) || 0;
    state.failedStreak = Number(run.failedStreak) || 0;
    state.batchDone = Number(run.batchDone) || 0;
    state.serialSinceRefresh = Number(run.serialSinceRefresh) || 0;
    state.effectiveLimit = Number(run.batchLimit) || state.settings.batchLimit;
    state.paused = Boolean(run.paused);
    state.processedKeys = new Set(Array.isArray(run.processedKeys) ? run.processedKeys : []);
    state.logs = Array.isArray(run.logs) ? run.logs : [];
    renderLog();

    if (run.inFlightMember && run.inFlightMember.name) {
      const inKey = run.inFlightMember.key || run.inFlightMember.name.toLowerCase();
      state.processedKeys.add(inKey);
      await markRecentDone(inKey, run.inFlightMember.userId);
      state.processedCount++;
      state.batchDone++;
      state.serialSinceRefresh++;
      state.failedStreak = 0;
      addLog(`Recovered after reload — counted ${run.inFlightMember.name} (${state.batchDone}/${state.effectiveLimit}).`, 'ok');
      run.inFlightMember = null;
      run.batchDone = state.batchDone;
      run.serialSinceRefresh = state.serialSinceRefresh;
      run.processedCount = state.processedCount;
      run.failedStreak = 0;

      if (state.batchDone >= state.effectiveLimit) {
        await clearActiveRun();
        setStatus('done', `Batch done (${state.batchDone}/${state.effectiveLimit})`);
        addLog(`Batch complete (${state.batchDone}/${state.effectiveLimit}).`, 'ok');
        if (!isGroupMembersPage()) {
          await saveLastSummary(groupSlug, 'done', `Batch done (${state.batchDone}/${state.effectiveLimit})`);
          location.assign(run.membersUrl || getMembersUrl());
        }
        return;
      }
      await saveActiveRun(run);
    }

    if (!isGroupMembersPage()) {
      setStatus('running', `Returning (${state.batchDone}/${state.effectiveLimit})`);
      addLog('Facebook redirected away — returning to People list...', 'warn');
      renderUI();
      await sleep(400);
      if (!state.stopRequested && state.activeRun) {
        location.assign(run.membersUrl || getMembersUrl());
      }
      return;
    }

    setStatus('running', `Loading (${state.batchDone}/${state.effectiveLimit})`);
    const loaded = await waitForMembersRows(10000);
    if (state.stopRequested || !state.activeRun) {
      await clearActiveRun();
      setStatus('idle', 'Stopped');
      return;
    }
    if (!loaded) {
      await clearActiveRun();
      setStatus('error', 'No rows loaded');
      const msg = 'Could not find member rows after reload. Stopping safely.';
      addLog(msg, 'err');
      sendRemoteNotify(msg, 'err');
      return;
    }

    runLoop(null, {
      ...state.activeRun,
      batchDone: state.batchDone,
      serialSinceRefresh: state.serialSinceRefresh,
      processedCount: state.processedCount
    });
  }

  async function init() {
    setupGraphqlEventListener();
    await loadSettings();
    await loadGraphqlTemplate();
    await loadRecentDone();
    createPanel();
    startSpaWatcher();
    setupMessageListener();
    startRemotePoller();
    await maybeResumeActiveRun();
  }

  init();
})();
