/* reel-it portal — local review & publish desk (plain DOM, safe text only) */

const TOKEN_KEY = 'reelit.portal.token';
const POLL_MS = 5000;
const FLASH_MS = 1200;
const TOKEN_MESSAGE = 'No session token in the URL. Reopen the link printed in your terminal.';
const AUTH_MESSAGE = 'Session token rejected or missing. Reopen the link printed in your terminal.';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'in_progress', label: 'In progress' },
  { key: 'ready', label: 'Ready for review' },
  { key: 'approved', label: 'Approved' },
  { key: 'published', label: 'Published' },
  { key: 'failed', label: 'Failed' },
  { key: 'dropped', label: 'Dropped' },
];

const TILE_DEFS = [
  { key: 'all', label: 'Total reels' },
  ...FILTERS.slice(1).map((filter) => ({ key: filter.key, label: filter.label })),
];

const TONE_BY_STATUS = {
  passed: 'passed', approved: 'passed', published: 'passed', complete: 'passed',
  completed: 'passed', done: 'passed', success: 'passed', ok: 'passed', pass: 'passed',
  running: 'running', uploading: 'running', processing: 'running', queued: 'running',
  in_progress: 'running', active: 'running',
  waiting: 'waiting', pending: 'waiting', ready: 'waiting', ready_for_review: 'waiting',
  failed: 'failed', error: 'failed', blocking: 'failed', needs_fixes: 'failed',
  dropped: 'dropped',
  not_published: 'muted', skipped: 'muted', unknown: 'muted',
};

const dom = {
  main: document.getElementById('main'),
  tokenBanner: document.getElementById('token-banner'),
  tokenBannerText: document.getElementById('token-banner-text'),
  networkBanner: document.getElementById('network-banner'),
  networkBannerText: document.getElementById('network-banner-text'),
  networkRetry: document.getElementById('network-retry'),
  refresh: document.getElementById('refresh-button'),
  connection: document.getElementById('connection'),
  connectionLabel: document.getElementById('connection-label'),
  updatedAt: document.getElementById('updated-at'),
  live: document.getElementById('live-region'),
  modalRoot: document.getElementById('modal-root'),
};

const state = {
  token: readToken(),
  view: 'dashboard',
  reelId: null,
  reels: null,
  totals: null,
  quota: null,
  dashboardPublisher: null,
  filter: 'all',
  detail: null,
  detailFingerprint: '',
  detailRenderedId: null,
  stageStatuses: null,
  flashStages: new Set(),
  dashFingerprint: '',
  dashEls: null,
  lastFetchAt: null,
  networkDown: false,
  requestSeq: 0,
  controller: null,
  pollTimer: null,
  modal: null,
  lastRun: null,
  runOpen: true,
  approving: false,
  approveFormOpen: false,
  approveNote: '',
  publishing: null,
  publishStartedAt: 0,
  elapsedTimer: null,
  dryRun: false,
};

/* ------------------------------------------------------------------------- */
/* Small DOM helpers                                                         */
/* ------------------------------------------------------------------------- */

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  const { class: className, text, attrs, on, dataset, ...rest } = props || {};

  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) continue;
      node.setAttribute(name, value === true ? '' : String(value));
    }
  }
  if (on) {
    for (const [type, handler] of Object.entries(on)) {
      if (typeof handler === 'function') node.addEventListener(type, handler);
    }
  }
  if (dataset) {
    for (const [key, value] of Object.entries(dataset)) {
      if (value !== undefined && value !== null) node.dataset[key] = String(value);
    }
  }
  for (const [key, value] of Object.entries(rest)) {
    if (value === undefined) continue;
    node[key] = value;
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

function badge(label, tone, extraClass = '') {
  const safeTone = ['passed', 'running', 'waiting', 'failed', 'dropped', 'muted'].includes(tone)
    ? tone
    : 'muted';
  return el('span', {
    class: `badge badge-${safeTone}${extraClass ? ` ${extraClass}` : ''}`,
  }, label);
}

function str(value) {
  return typeof value === 'string' ? value : '';
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function statusLabel(value) {
  if (typeof value !== 'string' || !value.trim()) return 'Unknown';
  const cleaned = value.replace(/[_-]+/g, ' ').trim();
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function toneFor(value) {
  if (typeof value !== 'string') return 'muted';
  return TONE_BY_STATUS[value.toLowerCase()] || 'muted';
}

function displayText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function compactText(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(compactText).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, item]) => `${key}: ${compactText(item)}`)
      .filter((entry) => entry.trim())
      .join(', ');
  }
  return String(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatAbsolute(value) {
  const date = parseDate(value);
  if (!date) return '';
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

function formatLocal(value) {
  const date = parseDate(value);
  if (!date) return '';
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function timeAgo(value) {
  const date = parseDate(value);
  if (!date) return 'unknown';
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds >= 60) {
    const minutes = Math.floor(seconds / 60);
    const rest = Math.round(seconds % 60);
    return `${minutes}m ${String(rest).padStart(2, '0')}s`;
  }
  return `${seconds.toFixed(1)}s`;
}

function formatBytes(size) {
  const value = num(size);
  if (value === null) return '';
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB'];
  let amount = value / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  return `${amount.toFixed(amount >= 10 ? 0 : 1)} ${units[index]}`;
}

function safeExternalUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {
    return null;
  }
  return null;
}

function safeMediaUrl(value) {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//')) return null;
  return value;
}

function agoEl(value, className = '') {
  const date = parseDate(value);
  if (!date) return el('span', { class: className }, 'No timestamp');
  return el('span', {
    class: className,
    attrs: { 'data-ago': date.toISOString(), title: formatAbsolute(date) },
  }, timeAgo(date));
}

function announce(message) {
  if (!message) return;
  dom.live.textContent = '';
  window.setTimeout(() => {
    dom.live.textContent = message;
  }, 30);
}

/* ------------------------------------------------------------------------- */
/* Token + API                                                               */
/* ------------------------------------------------------------------------- */

function readToken() {
  try {
    const params = new URLSearchParams(location.search);
    const fromUrl = params.get('token');
    if (fromUrl) {
      sessionStorage.setItem(TOKEN_KEY, fromUrl);
      params.delete('token');
      const query = params.toString();
      const clean = `${location.pathname}${query ? `?${query}` : ''}${location.hash}`;
      history.replaceState(history.state, '', clean);
      return fromUrl;
    }
    return sessionStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

class ApiError extends Error {
  constructor(message, status = 0, payload = null, auth = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
    this.auth = auth;
  }
}

class NetworkFailure extends Error {
  constructor(message) {
    super(message);
    this.name = 'NetworkFailure';
  }
}

async function getJson(path, { signal } = {}) {
  let response;
  try {
    response = await fetch(path, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') throw error;
    throw new NetworkFailure("Can't reach the portal");
  }
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const message = (data && (data.message || data.error)) ||
      `Request failed (${response.status})`;
    throw new ApiError(String(message), response.status, data);
  }
  return data;
}

async function postJson(path, body) {
  const headers = { accept: 'application/json', 'content-type': 'application/json' };
  if (state.token) headers['x-portal-token'] = state.token;

  let response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new NetworkFailure("Can't reach the portal");
  }

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (response.status === 401 || response.status === 403) {
    throw new ApiError(AUTH_MESSAGE, response.status, data, true);
  }
  if (!response.ok) {
    const message = (data && (data.message || data.error)) ||
      `Request failed (${response.status})`;
    throw new ApiError(String(message), response.status, data);
  }
  return data ?? { ok: true };
}

async function loadFileText(rel) {
  if (!state.reelId) throw new Error('No reel selected.');
  let response;
  try {
    response = await fetch(
      `/api/reels/${encodeURIComponent(state.reelId)}/file?rel=${encodeURIComponent(rel)}`,
      { headers: { accept: 'text/plain, application/json' }, cache: 'no-store' },
    );
  } catch {
    throw new NetworkFailure("Can't reach the portal");
  }
  if (!response.ok) {
    let message = `Could not open file (${response.status})`;
    try {
      const data = await response.json();
      message = data?.message || data?.error || message;
    } catch {
      /* ignore body parsing errors */
    }
    throw new Error(String(message));
  }
  return response.text();
}

function messageFor(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error || 'Something went wrong.');
}

function requireToken() {
  if (state.token) return true;
  showTokenBanner(TOKEN_MESSAGE);
  announce(TOKEN_MESSAGE);
  return false;
}

function showTokenBanner(message) {
  dom.tokenBannerText.textContent = message || TOKEN_MESSAGE;
  dom.tokenBanner.hidden = false;
  dom.tokenBanner.classList.remove('is-pulsing');
  void dom.tokenBanner.offsetWidth;
  dom.tokenBanner.classList.add('is-pulsing');
  window.setTimeout(() => dom.tokenBanner.classList.remove('is-pulsing'), 1300);
}

/* ------------------------------------------------------------------------- */
/* Connection, banners, clock                                                */
/* ------------------------------------------------------------------------- */

function setConnection(ok, detail = '') {
  dom.connection.dataset.state = ok ? 'live' : 'offline';
  dom.connectionLabel.textContent = ok ? 'live' : 'offline';
  if (ok) {
    const wasDown = state.networkDown;
    state.networkDown = false;
    dom.networkBanner.hidden = true;
    dom.networkBanner.removeAttribute('title');
    if (wasDown) announce('Connection restored');
  } else {
    state.networkDown = true;
    dom.networkBannerText.textContent = "Can't reach the portal";
    if (detail) dom.networkBanner.setAttribute('title', detail);
    dom.networkBanner.hidden = false;
  }
}

function markUpdated() {
  state.lastFetchAt = new Date();
  updateUpdatedLabel();
}

function updateUpdatedLabel() {
  dom.updatedAt.textContent = state.lastFetchAt
    ? `Updated ${timeAgo(state.lastFetchAt)}`
    : 'Not updated yet';
  if (state.lastFetchAt) {
    dom.updatedAt.setAttribute('title', formatAbsolute(state.lastFetchAt));
  }
}

function updateAgoLabels() {
  for (const node of document.querySelectorAll('[data-ago]')) {
    const value = node.getAttribute('data-ago');
    if (value) node.textContent = timeAgo(value);
  }
}

function setRefreshing(active) {
  dom.refresh.classList.toggle('is-busy', Boolean(active));
  dom.refresh.setAttribute('aria-busy', String(Boolean(active)));
}

/* ------------------------------------------------------------------------- */
/* Router                                                                    */
/* ------------------------------------------------------------------------- */

function parseRoute() {
  const hash = location.hash || '';
  if (hash.startsWith('#/reel/')) {
    let raw = hash.slice('#/reel/'.length);
    try {
      raw = decodeURIComponent(raw);
    } catch {
      raw = '';
    }
    const id = raw.replace(/\/+$/, '');
    if (id && !id.includes('/')) return { view: 'detail', id };
  }
  return { view: 'dashboard' };
}

function onRoute() {
  const route = parseRoute();
  const rawHash = location.hash || '';

  if (route.view === 'dashboard' && rawHash && rawHash !== '#' && rawHash !== '#/') {
    history.replaceState(history.state, '', `${location.pathname}${location.search}#/`);
  }

  const changed = state.view !== route.view ||
    (route.view === 'detail' && state.reelId !== route.id);

  if (changed) {
    closeModal({ restoreFocus: false });
    state.view = route.view;
    state.reelId = route.view === 'detail' ? route.id : null;
    state.detail = null;
    state.detailFingerprint = '';
    state.detailRenderedId = null;
    state.stageStatuses = null;
    state.flashStages = new Set();
    state.dashEls = null;
    state.dashFingerprint = '';
    state.lastRun = null;
    state.runOpen = true;
    state.approving = false;
    state.approveFormOpen = false;
    state.approveNote = '';
    state.publishing = null;
    state.dryRun = false;
    window.scrollTo({ top: 0, behavior: 'auto' });

    if (state.view === 'dashboard' && state.reels) {
      renderDashboardData();
    } else if (state.view === 'dashboard') {
      renderLoading('Loading reels…');
    } else {
      renderLoading(`Loading reel ${route.id}…`);
    }
  }

  refreshCurrent({ silent: false });
  schedulePoll();
}

function schedulePoll() {
  if (state.pollTimer !== null) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (document.visibilityState !== 'visible') return;
  state.pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') refreshCurrent({ silent: true });
  }, POLL_MS);
}

function onVisibilityChange() {
  if (document.visibilityState === 'visible') {
    refreshCurrent({ silent: true });
    schedulePoll();
  } else if (state.pollTimer !== null) {
    window.clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function refreshCurrent({ silent = false } = {}) {
  const seq = ++state.requestSeq;
  if (state.controller) state.controller.abort();
  const controller = new AbortController();
  state.controller = controller;
  if (!silent) setRefreshing(true);

  try {
    if (state.view === 'dashboard') {
      await loadDashboard(seq, controller.signal);
    } else if (state.view === 'detail' && state.reelId) {
      await loadDetail(seq, controller.signal);
    }
    if (seq !== state.requestSeq) return;
    setConnection(true);
    markUpdated();
  } catch (error) {
    if (error?.name === 'AbortError' || seq !== state.requestSeq) return;
    // Only an unreachable server is "offline"; an HTTP error still answered.
    if (error instanceof NetworkFailure) setConnection(false, messageFor(error));
    else setConnection(true);
    if (state.view === 'dashboard' && !state.reels) {
      renderDashboardError(error);
    } else if (state.view === 'detail' && !state.detail) {
      renderDetailError(error);
    }
  } finally {
    if (seq === state.requestSeq) setRefreshing(false);
  }
}

/* ------------------------------------------------------------------------- */
/* Dashboard                                                                 */
/* ------------------------------------------------------------------------- */

async function loadDashboard(seq, signal) {
  const data = await getJson('/api/reels', { signal });
  if (seq !== state.requestSeq || state.view !== 'dashboard') return;

  state.reels = Array.isArray(data?.reels) ? data.reels : [];
  state.totals = isPlainObject(data?.totals) ? data.totals : null;
  state.quota = data?.quota ?? null;
  state.dashboardPublisher = data?.publisher ?? null;

  const fingerprint = JSON.stringify([
    state.reels,
    state.totals,
    state.quota,
    state.dashboardPublisher,
  ]);

  if (fingerprint !== state.dashFingerprint || !state.dashEls) {
    state.dashFingerprint = fingerprint;
    renderDashboardData();
  }
}

function renderDashboardData() {
  if (!state.dashEls) buildDashboardShell();

  const refs = state.dashEls;
  const reels = Array.isArray(state.reels) ? state.reels : [];

  for (const def of TILE_DEFS) {
    const tileRef = refs.tiles.get(def.key);
    if (!tileRef) continue;
    const value = def.key === 'all'
      ? (num(state.totals?.reels) ?? reels.length)
      : (num(state.totals?.[def.key]) ?? countFilter(reels, def.key));
    tileRef.count.textContent = String(value);
    tileRef.tile.setAttribute('aria-pressed', String(state.filter === def.key));
  }

  for (const filter of FILTERS) {
    const chipRef = refs.chips.get(filter.key);
    if (!chipRef) continue;
    chipRef.count.textContent = String(countFilter(reels, filter.key));
    chipRef.chip.setAttribute('aria-pressed', String(state.filter === filter.key));
  }

  refs.quota.replaceChildren(buildQuota(state.quota));
  renderReelGrid();
}

function buildDashboardShell() {
  const refs = {
    tiles: new Map(),
    chips: new Map(),
    quota: el('div', { class: 'quota-box' }),
    chipsWrap: el('div', { class: 'chips' }),
    meta: el('p', { class: 'filter-meta', attrs: { 'aria-live': 'polite' } }),
    grid: el('div', { class: 'reel-grid' }),
  };

  for (const def of TILE_DEFS) {
    const count = el('span', { class: 'total-value' }, '0');
    const tile = el('button', {
      class: `total-tile${def.key === 'all' ? ' total-tile-all' : ''}`,
      attrs: {
        type: 'button',
        'data-filter': def.key,
        'aria-pressed': 'false',
      },
      on: { click: () => setFilter(def.key) },
    }, count, el('span', { class: 'total-label' }, def.label));
    refs.tiles.set(def.key, { tile, count });
  }

  for (const filter of FILTERS) {
    const count = el('span', { class: 'chip-count' }, '0');
    const chip = el('button', {
      class: 'chip',
      attrs: {
        type: 'button',
        'data-filter': filter.key,
        'aria-pressed': 'false',
      },
      on: { click: () => setFilter(filter.key) },
    }, el('span', { class: 'chip-label' }, filter.label), count);
    refs.chips.set(filter.key, { chip, count });
    refs.chipsWrap.append(chip);
  }

  const totals = el('div', {
    class: 'totals',
    attrs: { role: 'group', 'aria-label': 'Reel totals and filters' },
  });
  for (const def of TILE_DEFS) {
    const entry = refs.tiles.get(def.key);
    if (entry) totals.append(entry.tile);
  }

  const view = el('div', { class: 'view view-dashboard' },
    el('div', { class: 'view-head' },
      el('div', { class: 'view-heading' },
        el('p', { class: 'eyebrow' }, 'Pipeline overview'),
        el('h1', { class: 'view-title' }, 'Reels')),
      refs.quota),
    totals,
    el('section', {
      class: 'filter-bar',
      attrs: { 'aria-label': 'Filter reels' },
    },
    el('h2', { class: 'sr-only' }, 'Filter reels'),
    refs.chipsWrap,
    refs.meta),
    el('section', {
      class: 'reel-section',
      attrs: { 'aria-label': 'Reels' },
    },
    el('h2', { class: 'sr-only' }, 'Reels'),
    refs.grid));

  state.dashEls = refs;
  dom.main.replaceChildren(view);
}

function countFilter(reels, key) {
  if (key === 'all') return reels.length;
  return reels.filter((reel) => Array.isArray(reel?.buckets) && reel.buckets.includes(key)).length;
}

function setFilter(key) {
  if (!FILTERS.some((filter) => filter.key === key)) key = 'all';
  if (state.filter === key) return;
  state.filter = key;
  const filter = FILTERS.find((item) => item.key === key);
  announce(`Filter: ${filter ? filter.label : 'All'}`);
  if (state.dashEls) {
    const reels = Array.isArray(state.reels) ? state.reels : [];
    for (const item of FILTERS) {
      const chipRef = state.dashEls.chips.get(item.key);
      if (chipRef) chipRef.chip.setAttribute('aria-pressed', String(key === item.key));
    }
    for (const def of TILE_DEFS) {
      const tileRef = state.dashEls.tiles.get(def.key);
      if (tileRef) tileRef.tile.setAttribute('aria-pressed', String(key === def.key));
    }
    renderReelGrid();
    // Keep counts/metadata fresh without rebuilding the whole page.
    const meta = state.dashEls.meta;
    if (meta) meta.setAttribute('data-reels', String(reels.length));
  }
}

function renderReelGrid() {
  const refs = state.dashEls;
  if (!refs) return;
  const reels = Array.isArray(state.reels) ? state.reels : [];
  const filtered = state.filter === 'all'
    ? reels
    : reels.filter((reel) => Array.isArray(reel?.buckets) && reel.buckets.includes(state.filter));
  const active = FILTERS.find((filter) => filter.key === state.filter) || FILTERS[0];

  refs.meta.textContent = state.filter === 'all'
    ? `${reels.length} ${reels.length === 1 ? 'reel' : 'reels'}`
    : `${filtered.length} of ${reels.length} reels · ${active.label}`;

  if (!filtered.length) {
    refs.grid.replaceChildren(buildDashboardEmpty(state.filter !== 'all'));
    return;
  }
  refs.grid.replaceChildren(...filtered.map(buildReelCard));
}

function buildDashboardEmpty(filtered) {
  const action = filtered
    ? el('button', {
      class: 'btn btn-primary',
      attrs: { type: 'button' },
      on: { click: () => setFilter('all') },
    }, 'Show all reels')
    : el('button', {
      class: 'btn btn-primary',
      attrs: { type: 'button' },
      on: { click: () => refreshCurrent({ silent: false }) },
    }, 'Refresh');

  return el('div', { class: 'empty-state' },
    el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
    el('h2', { class: 'empty-title' }, filtered ? 'Nothing in this filter' : 'No reels yet'),
    el('p', { class: 'empty-copy' }, filtered
      ? 'No reels are currently in this state. Try another filter.'
      : 'Run the pipeline to produce your first reel. It will appear here when it has a record.'),
    action);
}

function buildQuota(quota) {
  if (!isPlainObject(quota)) {
    return el('span', { class: 'quota-pill is-muted' }, 'Voice quota: not recorded');
  }
  const used = num(quota.used);
  const limit = num(quota.limit);
  const remaining = num(quota.remaining);
  if (used === null || limit === null) {
    return el('span', { class: 'quota-pill is-muted' }, 'Voice quota: not recorded');
  }
  const date = str(quota.date);
  const empty = remaining !== null ? remaining <= 0 : used >= limit;
  const text = `Voice quota ${used} / ${limit} today${date ? ` (${date})` : ''}`;
  return el('span', {
    class: `quota-pill${empty ? ' is-empty' : ''}`,
    attrs: {
      title: remaining !== null
        ? `${remaining} remaining${empty ? ' — quota exhausted' : ''}`
        : '',
    },
  }, empty ? '⚠ ' : '', text);
}

function buildReelCard(reel) {
  const summary = isPlainObject(reel) ? reel : {};
  const id = str(summary.id);
  const primary = str(summary.titles?.primary).trim() || 'Untitled reel';
  const secondary = Array.isArray(summary.titles?.secondary)
    ? summary.titles.secondary.filter((item) => typeof item === 'string' && item.trim())
    : [];
  const linkId = id || 'unknown';

  const title = el('h2', { class: 'card-title' },
    el('a', {
      class: 'card-title-link',
      attrs: { href: `#/reel/${encodeURIComponent(linkId)}` },
    }, primary));

  const titleBlock = el('div', { class: 'card-titles' }, title);
  if (secondary.length) {
    titleBlock.append(el('div', { class: 'secondary-titles' },
      ...secondary.map((item) => el('span', { class: 'secondary-title' }, item))));
  }

  const overall = badge(
    statusLabel(summary.overall),
    toneFor(summary.overall),
    summary.overall ? '' : 'badge-quiet',
  );

  const stage = summary.currentStage;
  const stagePill = stage && typeof stage === 'object'
    ? el('span', {
      class: `stage-pill tone-${toneFor(stage.status)}`,
      attrs: { title: `Current stage: ${str(stage.id)} — ${statusLabel(stage.status)}` },
    }, `${str(stage.id) || 'Stage'} · ${str(stage.status).replace(/[_-]+/g, ' ')}`)
    : el('span', { class: 'stage-pill is-muted' }, 'No active stage');

  const idLine = el('span', { class: 'reel-id mono', attrs: { title: 'Reel id' } }, id || 'no id');

  const progress = isPlainObject(summary.stageProgress) ? summary.stageProgress : {};
  const done = Math.max(0, num(progress.done) ?? 0);
  const total = Math.max(0, num(progress.total) ?? 0);
  const progressBlock = buildProgress(done, total, primary);

  const pubs = el('div', { class: 'pub-row' },
    buildPublishBadge('Instagram', 'IG', summary.publish?.instagram),
    buildPublishBadge('YouTube', 'YT', summary.publish?.youtube));

  const foot = el('div', { class: 'card-foot' });
  if (summary.approval?.approved) {
    const approvedAt = formatAbsolute(summary.approval.approved_at);
    const note = str(summary.approval.note);
    foot.append(el('span', {
      class: 'approved-chip',
      attrs: { title: `Approved${approvedAt ? ` ${approvedAt}` : ''}${note ? ` — ${note}` : ''}` },
    }, '✓ Approved'));
  }
  const missing = missingItems(summary);
  if (missing.length) {
    foot.append(el('span', {
      class: 'missing-chip',
      attrs: { title: 'Required to publish: title, description and thumbnail' },
    }, `Missing: ${missing.join(', ')}`));
  }
  foot.append(agoEl(summary.updatedAt, 'card-updated muted'));

  const card = el('article', {
    class: 'reel-card',
    attrs: { 'data-reel-id': id },
  },
  el('div', { class: 'card-head' }, titleBlock, overall),
  el('div', { class: 'card-meta' }, idLine, stagePill),
  progressBlock,
  pubs,
  foot);

  card.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.target.closest('a, button, input, label, select, textarea')) return;
    if (String(window.getSelection() || '').trim()) return;
    location.hash = `#/reel/${encodeURIComponent(linkId)}`;
  });

  return card;
}

function buildProgress(done, total, title) {
  if (!total) {
    return el('div', { class: 'progress-block' },
      el('span', { class: 'progress-label is-muted' }, 'No stage progress'));
  }
  const now = Math.min(done, total);
  const percent = Math.max(0, Math.min(100, Math.round((now / total) * 100)));
  return el('div', { class: 'progress-block' },
    el('div', {
      class: 'progress-track',
      attrs: {
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': String(total),
        'aria-valuenow': String(now),
        'aria-label': `Stage progress for ${title}`,
      },
    }, el('span', {
      class: 'progress-fill',
      attrs: { style: `width: ${percent}%` },
    })),
    el('span', { class: 'progress-label' }, `${now}/${total} stages`));
}

function buildPublishBadge(network, short, record) {
  if (!isPlainObject(record)) {
    return el('span', {
      class: 'pub pub-empty',
      attrs: { title: `${network}: no publish record` },
    }, `${short} —`);
  }
  const status = str(record.status) || 'not_published';
  const tone = toneFor(status);
  const label = `${short} ${statusLabel(status).toLowerCase()}`;
  const url = status === 'published' ? safeExternalUrl(record.url) : null;
  const dry = record.dry_run === true ? ' · dry run' : '';
  const tip = `${network}: ${statusLabel(status)}${dry}${record.remote_id ? ` · id ${record.remote_id}` : ''}`;

  if (url) {
    return el('a', {
      class: `pub pub-${tone}`,
      attrs: {
        href: url,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: `${tip} — view post`,
        'aria-label': `${tip} — view post`,
      },
    }, `${label}${dry}`, el('span', { class: 'ext', attrs: { 'aria-hidden': 'true' } }, ' ↗'));
  }
  return el('span', {
    class: `pub pub-${tone}`,
    attrs: { title: tip },
  }, `${label}${dry}`);
}

/* ------------------------------------------------------------------------- */
/* Detail                                                                    */
/* ------------------------------------------------------------------------- */

async function loadDetail(seq, signal) {
  const id = state.reelId;
  if (!id) return;
  const data = await getJson(`/api/reels/${encodeURIComponent(id)}`, { signal });
  if (seq !== state.requestSeq || state.view !== 'detail' || state.reelId !== id) return;
  if (!isPlainObject(data)) throw new Error('Unexpected reel detail response.');

  const stages = Array.isArray(data.stages) ? data.stages : [];
  const nextStatuses = new Map();
  const flashes = new Set();
  for (const stage of stages) {
    if (!isPlainObject(stage)) continue;
    const stageId = str(stage.id);
    if (!stageId) continue;
    const nextStatus = str(stage.status);
    nextStatuses.set(stageId, nextStatus);
    if (state.stageStatuses?.has(stageId) && state.stageStatuses.get(stageId) !== nextStatus) {
      flashes.add(stageId);
    }
  }

  const fingerprint = JSON.stringify([
    data.summary,
    data.pipeline,
    data.stages,
    data.prompts,
    data.reviews,
    data.script,
    data.story,
    data.caption,
    data.media,
    data.publisher,
    data.quota,
    data.release,
  ]);

  const idChanged = state.detailRenderedId !== id;
  if (fingerprint !== state.detailFingerprint || idChanged) {
    state.detail = data;
    state.detailFingerprint = fingerprint;
    state.detailRenderedId = id;
    state.flashStages = flashes;
    renderDetailPreservingScroll();
    state.flashStages = new Set();
    if (flashes.size) {
      announce(`Stage update: ${[...flashes].map((stageId) => {
        return `${stageId} is now ${statusLabel(nextStatuses.get(stageId)).toLowerCase()}`;
      }).join(', ')}`);
    }
  } else {
    state.detail = data;
  }
  state.stageStatuses = nextStatuses;
}

function renderDetailPreservingScroll() {
  const scrollY = window.scrollY;
  renderDetailView();
  window.scrollTo({ top: scrollY, behavior: 'auto' });
}

function renderDetailNow() {
  if (state.detail) renderDetailPreservingScroll();
}

function renderDetailView() {
  const detail = state.detail;
  if (!detail) return;

  const view = el('div', { class: 'view view-detail' },
    buildDetailHeader(detail),
    el('div', { class: 'detail-grid' },
      el('div', { class: 'detail-main' },
        buildTimeline(detail),
        buildScript(detail),
        buildStory(detail),
        buildMedia(detail)),
      el('div', { class: 'detail-side' },
        buildPublishPanel(detail))));

  dom.main.replaceChildren(view);

  if (state.approveFormOpen) {
    window.requestAnimationFrame(() => {
      const input = dom.main.querySelector('.note-input');
      if (input) input.focus({ preventScroll: true });
    });
  }
}

function buildDetailHeader(detail) {
  const summary = isPlainObject(detail.summary) ? detail.summary : {};
  const pipeline = isPlainObject(detail.pipeline) ? detail.pipeline : {};
  const primary = str(summary.titles?.primary).trim() || 'Untitled reel';
  const secondary = Array.isArray(summary.titles?.secondary)
    ? summary.titles.secondary.filter((item) => typeof item === 'string' && item.trim())
    : [];
  const id = str(summary.id);
  const pack = packName(pipeline.pack);
  const approved = Boolean(summary.approval?.approved);

  const meta = el('div', { class: 'detail-meta' },
    el('span', { class: 'meta-chip mono' }, id || 'no id'),
    pack ? el('span', { class: 'meta-chip' }, `pack: ${pack}`) : null,
    badge(statusLabel(summary.overall), toneFor(summary.overall),
      summary.overall ? '' : 'badge-quiet'),
    badge(approved ? 'Approved' : 'Not approved', approved ? 'passed' : 'muted'),
    buildPublishBadge('Instagram', 'IG', summary.publish?.instagram),
    buildPublishBadge('YouTube', 'YT', summary.publish?.youtube),
    agoEl(summary.updatedAt, 'meta-updated muted'));

  const header = el('header', { class: 'detail-hero' },
    el('a', { class: 'back-link', attrs: { href: '#/' } }, '← All reels'),
    el('p', { class: 'eyebrow' }, 'Reel detail'),
    el('h1', { class: 'detail-title' }, primary));

  if (secondary.length) {
    header.append(el('div', { class: 'detail-secondary' },
      ...secondary.map((item) => el('p', {}, item))));
  }
  if (str(pipeline.conceptName).trim()) {
    header.append(el('p', { class: 'detail-concept muted' },
      `Concept: ${str(pipeline.conceptName).trim()}`));
  }
  if (str(summary.overall) === 'dropped' && str(pipeline.droppedReason).trim()) {
    header.append(el('p', { class: 'detail-concept dropped-note' },
      `Dropped: ${str(pipeline.droppedReason).trim()}`));
  }
  header.append(meta);
  return header;
}

function packName(pack) {
  if (typeof pack === 'string') return pack.trim();
  if (isPlainObject(pack)) return str(pack.name).trim() || str(pack.id).trim();
  return '';
}

function buildTimeline(detail) {
  const stages = Array.isArray(detail.stages) ? detail.stages.filter(isPlainObject) : [];
  const section = el('section', {
    class: 'panel timeline-panel',
    attrs: { 'aria-labelledby': 'timeline-heading' },
  },
  sectionHead('Pipeline', 'Stage timeline', 'timeline-heading',
    stages.length ? `${stages.length} ${stages.length === 1 ? 'stage' : 'stages'}` : ''));

  if (!stages.length) {
    section.append(el('p', { class: 'empty-note' }, 'No stage records yet.'));
    return section;
  }

  const timeline = el('div', { class: 'timeline' });
  stages.forEach((stage, index) => timeline.append(buildStage(stage, index)));
  section.append(timeline);
  return section;
}

function sectionHead(eyebrow, title, id, note) {
  return el('div', { class: 'section-head' },
    el('div', { class: 'section-heading' },
      el('p', { class: 'eyebrow' }, eyebrow),
      el('h2', { class: 'section-title', attrs: { id } }, title)),
    note ? el('span', { class: 'count-pill' }, note) : null);
}

function buildStage(stage, index) {
  const stageId = str(stage.id) || `stage-${index + 1}`;
  const tone = toneFor(stage.status);
  const duration = stageDuration(stage);
  const round = num(stage.round);

  const heading = el('h3', { class: 'stage-title' },
    el('span', { class: 'stage-id mono' }, stageId),
    badge(statusLabel(stage.status), tone),
    round !== null && round > 0 ? el('span', { class: 'stage-round' }, `round ${round}`) : null);

  const facts = el('div', { class: 'stage-facts' });
  if (str(stage.model).trim()) {
    facts.append(el('span', { class: 'fact' },
      el('span', { class: 'fact-label' }, 'model'),
      el('span', { class: 'mono fact-value' }, str(stage.model))));
  }
  if (str(stage.provider).trim()) {
    facts.append(el('span', { class: 'fact' },
      el('span', { class: 'fact-label' }, 'provider'),
      el('span', { class: 'mono fact-value' }, str(stage.provider))));
  }
  if (str(stage.verdict).trim()) {
    facts.append(badge(statusLabel(stage.verdict), toneFor(stage.verdict), 'badge-small'));
  }
  if (stage.reused === true) {
    facts.append(el('span', { class: 'reused-tag' }, 'reused'));
  }
  const started = parseDate(stage.startedAt);
  const finished = parseDate(stage.finishedAt);
  if (started || finished) {
    const parts = [];
    if (started) parts.push(`started ${formatLocal(started)}`);
    if (finished) parts.push(`finished ${formatLocal(finished)}`);
    facts.append(el('span', {
      class: 'fact fact-time',
      attrs: {
        title: [
          started ? `Started ${formatAbsolute(started)}` : '',
          finished ? `Finished ${formatAbsolute(finished)}` : '',
        ].filter(Boolean).join(' · '),
      },
    }, parts.join(' · ')));
  }

  const card = el('article', {
    class: `stage tone-${tone}${state.flashStages.has(stageId) ? ' is-flash' : ''}`,
    attrs: { 'data-stage-id': stageId },
  },
  el('div', { class: 'stage-head' },
    heading,
    el('span', { class: 'stage-duration mono' }, duration || '—')),
  facts);

  if (str(stage.error).trim()) {
    card.append(el('p', { class: 'stage-error' }, str(stage.error)));
  }

  const prompts = Array.isArray(stage.prompts) ? stage.prompts : [];
  const reviews = Array.isArray(stage.reviews) ? stage.reviews : [];
  const chips = [];
  for (const ref of prompts) {
    if (isPlainObject(ref)) chips.push(buildFileChip(ref, 'prompt'));
  }
  for (const ref of reviews) {
    if (isPlainObject(ref)) chips.push(buildFileChip(ref, 'review'));
  }
  if (chips.length) card.append(el('div', { class: 'file-row' }, ...chips));

  if (state.flashStages.has(stageId)) {
    window.setTimeout(() => {
      card.classList.remove('is-flash');
    }, FLASH_MS);
  }
  return card;
}

function stageDuration(stage) {
  const ledger = num(stage.ledgerWallClockSec);
  if (ledger !== null) {
    const base = formatDuration(ledger);
    if (!base) return null;
    const attempts = num(stage.ledgerAttempts);
    if (attempts !== null) {
      return `${base} · ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`;
    }
    return base;
  }
  const wall = num(stage.wallClockSec);
  return wall !== null ? formatDuration(wall) : null;
}

function buildFileChip(ref, kind) {
  const name = str(ref.name).trim() || str(ref.rel).trim() || 'file';
  const label = `${kind}: ${name}`;
  if (!str(ref.rel).trim()) {
    return el('span', { class: 'file-chip is-disabled' }, label);
  }
  return el('button', {
    class: `file-chip file-chip-${kind}`,
    attrs: {
      type: 'button',
      title: `Open ${kind} ${name}`,
    },
    on: { click: (event) => openFileViewer(ref, kind, event.currentTarget) },
  }, label);
}

/* ------------------------------------------------------------------------- */
/* Script, story, media                                                      */
/* ------------------------------------------------------------------------- */

function buildScript(detail) {
  const script = isPlainObject(detail.script) ? detail.script : null;
  const scenes = script && Array.isArray(script.scenes)
    ? script.scenes.filter(isPlainObject)
    : [];
  const section = el('section', {
    class: 'panel',
    attrs: { 'aria-labelledby': 'script-heading' },
  },
  sectionHead('Script', 'Scenes', 'script-heading',
    scenes.length ? `${scenes.length} ${scenes.length === 1 ? 'scene' : 'scenes'}` : ''));

  if (!scenes.length) {
    section.append(el('p', { class: 'empty-note' },
      'No script.json yet — the script writer has not produced scenes for this reel.'));
    return section;
  }

  const table = el('table', { class: 'script-table' },
    el('caption', { class: 'sr-only' }, 'Script scenes'),
    el('thead', {},
      el('tr', {},
        el('th', { attrs: { scope: 'col' } }, 'Scene'),
        el('th', { attrs: { scope: 'col' } }, 'Speaker'),
        el('th', { attrs: { scope: 'col' } }, 'Beat'),
        el('th', { attrs: { scope: 'col' } }, 'Text'),
        el('th', { attrs: { scope: 'col' } }, 'Background'))),
    el('tbody', {},
      ...scenes.map((scene, index) => {
        const sceneCell = el('td', { class: 'scene-cell' },
          el('span', { class: 'mono' }, str(scene.id) || String(index + 1)));
        const sub = [
          str(scene.layout).trim() ? `layout: ${compactText(scene.layout)}` : '',
          scene.props ? `props: ${compactText(scene.props)}` : '',
        ].filter(Boolean).join(' · ');
        if (sub) sceneCell.append(el('span', { class: 'sub-line' }, sub));
        return el('tr', {},
          sceneCell,
          el('td', {}, str(scene.speaker) || '—'),
          el('td', {}, str(scene.beat) || '—'),
          el('td', { class: 'script-text' }, str(scene.text) || '—'),
          el('td', {}, str(scene.background) || '—'));
      })));

  section.append(el('div', { class: 'table-scroll' }, table));
  return section;
}

function buildStory(detail) {
  const story = str(detail.story);
  const section = el('section', {
    class: 'panel',
    attrs: { 'aria-labelledby': 'story-heading' },
  }, sectionHead('Narrative', 'Story', 'story-heading'));

  if (!story.trim()) {
    section.append(el('p', { class: 'empty-note' }, 'No story notes recorded.'));
  } else {
    section.append(el('div', { class: 'prose-block' }, story));
  }
  return section;
}

function buildMedia(detail) {
  const media = isPlainObject(detail.media) ? detail.media : {};
  const summary = isPlainObject(detail.summary) ? detail.summary : {};
  const title = str(summary.titles?.primary).trim() || str(summary.id) || 'this reel';
  const render = isPlainObject(media.render) ? media.render : null;
  const cover = isPlainObject(media.cover) ? media.cover : null;
  const contact = isPlainObject(media.contactSheet) ? media.contactSheet : null;
  const caption = str(detail.caption);

  const section = el('section', {
    class: 'panel media-panel',
    attrs: { 'aria-labelledby': 'media-heading' },
  }, sectionHead('Output', 'Media', 'media-heading'));

  const layout = el('div', { class: 'media-layout' });
  const videoColumn = el('div', { class: 'video-column' });
  const renderUrl = render ? safeMediaUrl(render.url) : null;
  const coverUrl = cover ? safeMediaUrl(cover.url) : null;

  if (renderUrl) {
    videoColumn.append(el('div', { class: 'video-frame' },
      el('video', {
        class: 'reel-video',
        attrs: {
          controls: '',
          preload: 'metadata',
          playsinline: '',
          src: renderUrl,
          poster: coverUrl || undefined,
          'aria-label': `Rendered reel video: ${title}`,
        },
      })));
    const metaParts = [str(render.name), formatBytes(render.size)].filter(Boolean);
    if (metaParts.length) {
      videoColumn.append(el('p', { class: 'media-file mono' }, metaParts.join(' · ')));
    }
  } else {
    videoColumn.append(el('div', { class: 'video-frame video-empty' },
      el('span', {}, 'No render yet')));
  }

  const sideColumn = el('div', { class: 'media-side' });
  if (coverUrl) {
    sideColumn.append(el('figure', { class: 'media-figure cover-figure' },
      el('img', {
        class: 'cover-img',
        attrs: {
          src: coverUrl,
          alt: `Cover image for ${title}`,
          loading: 'lazy',
        },
      }),
      el('figcaption', {}, 'Cover')));
  }
  if (contact ? safeMediaUrl(contact.url) : false) {
    const contactUrl = safeMediaUrl(contact.url);
    sideColumn.append(el('figure', { class: 'media-figure contact-figure' },
      el('a', {
        class: 'contact-link',
        attrs: { href: contactUrl, target: '_blank', rel: 'noopener noreferrer' },
      }, el('img', {
        class: 'contact-img',
        attrs: {
          src: contactUrl,
          alt: `Contact sheet for ${title}`,
          loading: 'lazy',
        },
      })),
      el('figcaption', {}, 'Contact sheet')));
  }
  if (!coverUrl && !contact?.url) {
    sideColumn.append(el('p', { class: 'empty-note' }, 'No cover image yet.'));
  }

  const captionBlock = buildCaption(caption);
  sideColumn.append(captionBlock);

  layout.append(videoColumn, sideColumn);
  section.append(layout);
  return section;
}

function buildCaption(caption) {
  const block = el('div', { class: 'caption-block' });
  const head = el('div', { class: 'caption-head' }, el('h3', { class: 'subhead' }, 'Caption'));
  if (!caption.trim()) {
    block.append(head, el('p', { class: 'empty-note' }, 'No caption yet.'));
    return block;
  }
  const status = el('span', {
    class: 'copy-status',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  const copyButton = el('button', {
    class: 'btn btn-small',
    attrs: { type: 'button' },
    on: {
      click: async () => {
        const copied = await copyText(caption);
        status.textContent = copied ? 'Copied' : 'Copy failed — select the text instead';
        window.setTimeout(() => {
          if (status.isConnected) status.textContent = '';
        }, 2200);
      },
    },
  }, 'Copy caption');
  head.append(copyButton, status);
  block.append(head, el('pre', { class: 'caption-pre' }, caption));
  return block;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.append(area);
  let copied = false;
  try {
    area.select();
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  area.remove();
  return copied;
}

/* ------------------------------------------------------------------------- */
/* Publish panel + actions                                                   */
/* ------------------------------------------------------------------------- */

const TARGET_LABELS = {
  instagram: 'Instagram',
  youtube: 'YouTube',
  all: 'Instagram and YouTube',
};

function publisherAvailable(detail) {
  return detail?.publisher?.available !== false;
}

/**
 * Normalise the server's release readiness. An older server (or a malformed
 * payload) yields null, which keeps the previous behaviour: buttons follow
 * publisher availability only and the CLI stays the enforcing gate.
 */
function releaseOf(detail) {
  const release = detail?.release;
  if (!isPlainObject(release)) return null;
  if (!isPlainObject(release.allowed) || !isPlainObject(release.blockers)) return null;
  return release;
}

function releaseBlockers(release, target) {
  if (!release) return [];
  const list = release.blockers[target];
  return Array.isArray(list) ? list.map((item) => str(item).trim()).filter(Boolean) : [];
}

/** Required items (title, caption, cover) the reel lacks; empty when unknown. */
function missingItems(source) {
  const list = isPlainObject(source) ? source.missing : null;
  return Array.isArray(list) ? list.map((item) => str(item).trim()).filter(Boolean) : [];
}

const BUSY_TEXT = {
  update: 'Updating the YouTube title, description and thumbnail…',
  replace: 'Re-uploading to YouTube, then deleting the previous video…',
};

/** Buttons for an already published YouTube video: update it, or replace it. */
function buildPublishedActions(available, busy, release) {
  const actions = [
    { key: 'update', label: 'Update title/description/thumbnail', run: updateReel },
    { key: 'replace', label: 'Re-upload (replace)', run: replaceReel },
  ];
  const row = el('div', { class: 'published-actions' });
  for (const def of actions) {
    const gate = release && isPlainObject(release[def.key]) ? release[def.key] : null;
    const blocked = Boolean(gate) && gate.allowed !== true;
    const reasons = blocked && Array.isArray(gate.blockers) ? gate.blockers.map(str).filter(Boolean) : [];
    let title = '';
    if (!available) title = 'Publisher is not installed yet.';
    else if (blocked) title = reasons.join('; ') || 'Blocked by the release checks.';
    row.append(el('button', {
      class: `btn publish-btn${def.key === 'replace' ? ' btn-danger' : ''}`,
      attrs: { type: 'button', title, 'data-action': def.key },
      disabled: Boolean(busy || !available || blocked),
      on: { click: () => def.run() },
    }, def.label));
  }
  return row;
}

function releaseAllowed(detail, target) {
  const release = releaseOf(detail);
  if (!release) return true;
  return release.allowed[target] === true;
}

function buildPublishPanel(detail) {
  const summary = isPlainObject(detail.summary) ? detail.summary : {};
  const publisher = isPlainObject(detail.publisher) ? detail.publisher : {};
  const available = publisherAvailable(detail);
  const approval = isPlainObject(summary.approval) ? summary.approval : {};
  const approved = Boolean(approval.approved);
  const busy = Boolean(state.publishing || state.approving);

  const section = el('section', {
    class: 'panel publish-panel',
    attrs: { 'aria-labelledby': 'publish-heading' },
  }, sectionHead('Review & release', 'Publish', 'publish-heading',
    available ? '' : 'publisher missing'));

  if (!available) {
    section.append(el('div', { class: 'publisher-alert', attrs: { role: 'note' } },
      el('p', {}, 'Publisher not installed yet — engine/publish/cli.ts is missing. Controls will work once it lands.'),
      str(publisher.reason).trim()
        ? el('p', { class: 'publisher-reason' }, str(publisher.reason).trim())
        : null));
  }

  section.append(buildApprovalBlock(approval, approved, busy, available));
  section.append(buildPublishControls(available, busy, releaseOf(detail), summary));
  section.append(buildRunConsole());
  section.append(buildTargetCards(summary));
  return section;
}

function buildApprovalBlock(approval, approved, busy, available) {
  const block = el('div', { class: 'approval-block' },
    el('h3', { class: 'subhead' }, 'Approval'),
    el('div', { class: 'approval-line' },
      badge(approved ? 'Approved' : 'Not approved', approved ? 'passed' : 'muted'),
      str(approval.approved_at).trim()
        ? agoEl(approval.approved_at, 'approval-date muted')
        : null));

  if (str(approval.note).trim()) {
    block.append(el('p', { class: 'approval-note' }, str(approval.note).trim()));
  } else {
    block.append(el('p', { class: 'empty-note small' }, 'No approval note.'));
  }

  const approveButton = el('button', {
    class: 'btn btn-primary',
    attrs: {
      type: 'button',
      title: available ? '' : 'Publisher is not installed yet.',
    },
    disabled: Boolean(state.approving || state.publishing || !available),
    on: { click: startApprove },
  }, state.approving ? 'Approving…' : 'Approve reel');

  block.append(el('div', { class: 'approve-actions' }, approveButton));

  if (state.approveFormOpen) {
    const input = el('input', {
      class: 'note-input',
      attrs: {
        type: 'text',
        maxlength: '500',
        placeholder: 'Optional note',
        'aria-label': 'Optional approval note',
      },
      value: state.approveNote,
      on: {
        input: (event) => {
          state.approveNote = event.target.value;
        },
        keydown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            approveReel();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelApprove();
          }
        },
      },
    });
    block.append(el('div', { class: 'approve-form' },
      input,
      el('button', {
        class: 'btn btn-primary',
        attrs: { type: 'button' },
        disabled: Boolean(state.approving || state.publishing),
        on: { click: approveReel },
      }, 'Confirm approve'),
      el('button', {
        class: 'btn btn-quiet',
        attrs: { type: 'button' },
        on: { click: cancelApprove },
      }, 'Cancel')));
  }

  return block;
}

function buildPublishControls(available, busy, release, summary = {}) {
  const block = el('div', { class: 'publish-controls' },
    el('h3', { class: 'subhead' }, 'Release'));

  const dry = el('input', {
    attrs: { type: 'checkbox', id: 'dry-run-toggle' },
    checked: state.dryRun,
    disabled: Boolean(busy || !available),
    on: {
      change: (event) => {
        state.dryRun = Boolean(event.target.checked);
      },
    },
  });
  block.append(el('label', { class: `dry-row${busy || !available ? ' is-disabled' : ''}`, attrs: { for: 'dry-run-toggle' } },
    dry,
    el('span', {}, 'Dry run (no upload)')));

  const buttons = el('div', { class: 'publish-actions' });
  const defs = [
    { target: 'instagram', label: 'Publish to Instagram', primary: false },
    { target: 'youtube', label: 'Publish to YouTube', primary: false },
    { target: 'all', label: 'Publish to both', primary: true },
  ];
  // "Publish to both" needs both targets, so its blockers (already prefixed
  // per network) are the full explanation whenever any button is off.
  const shownBlockers = [...new Set(releaseBlockers(release, 'all'))];
  for (const def of defs) {
    const blocked = Boolean(release) && release.allowed[def.target] !== true;
    const reasons = blocked ? releaseBlockers(release, def.target) : [];
    let title = '';
    if (!available) title = 'Publisher is not installed yet.';
    else if (blocked) title = reasons.join('; ') || 'Blocked by the release checks.';
    buttons.append(el('button', {
      class: `btn publish-btn${def.primary ? ' btn-primary' : ''}`,
      attrs: { type: 'button', title },
      disabled: Boolean(busy || !available || blocked),
      on: { click: () => publishReel(def.target) },
    }, def.label));
  }
  block.append(buttons);

  const missing = missingItems(release);
  if (missing.length) {
    block.append(el('p', { class: 'missing-note', attrs: { role: 'alert' } },
      `Missing: ${missing.join(', ')}`));
  }

  const youtube = isPlainObject(summary.publish) ? summary.publish.youtube : null;
  if (isPlainObject(youtube) && youtube.status === 'published') {
    block.append(buildPublishedActions(available, busy, release));
  }

  if (release && (release.dryRun === true || release.killSwitch === true)) {
    const notes = [];
    if (release.dryRun === true) notes.push('Publish config is in dry-run mode: runs will not upload.');
    if (release.killSwitch === true) notes.push('Kill switch is on: publishing is stopped.');
    block.append(el('div', { class: 'release-mode', attrs: { role: 'note' } },
      ...notes.map((text) => el('p', {}, text))));
  }

  if (available && release && release.allowed.all !== true && shownBlockers.length) {
    block.append(el('div', { class: 'release-blockers', attrs: { role: 'note' } },
      el('p', { class: 'release-blockers-head' }, 'Why some release buttons are off'),
      el('ul', {}, ...shownBlockers.map((reason) => el('li', {}, reason)))));
  }

  if (busy) {
    const text = state.publishing
      ? (BUSY_TEXT[state.publishing] || `Publishing to ${TARGET_LABELS[state.publishing] || state.publishing}…`)
      : 'Approving…';
    block.append(el('div', { class: 'busy-row', attrs: { role: 'status' } },
      el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
      el('span', {}, text),
      state.publishing ? el('span', { class: 'publish-elapsed mono' }, `${elapsedText()} elapsed`) : null));
    block.append(el('div', {
      class: 'indeterminate',
      attrs: { role: 'progressbar', 'aria-label': text },
    }, el('span', {})));
  }

  return block;
}

function buildRunConsole() {
  const details = el('details', { class: 'run-console', open: state.runOpen });
  details.addEventListener('toggle', () => {
    state.runOpen = details.open;
  });

  if (!state.lastRun) {
    details.append(el('summary', { class: 'run-summary' },
      el('span', { class: 'run-action' }, 'CLI output'),
      el('span', { class: 'run-code mono muted' }, 'no runs yet')));
    details.append(el('p', { class: 'empty-note small' },
      'No CLI runs yet. Approve or publish to see output.'));
    return details;
  }

  const run = state.lastRun;
  details.append(el('summary', { class: 'run-summary' },
    badge(run.ok ? 'passed' : 'failed', run.ok ? 'passed' : 'failed'),
    el('span', { class: 'run-action' }, run.action),
    el('span', { class: 'run-code mono muted' },
      run.code !== null && run.code !== undefined ? `exit ${run.code}` : 'no exit code')));

  if (run.stdout) {
    details.append(el('div', { class: 'run-block' },
      el('p', { class: 'run-label' }, 'stdout'),
      el('pre', { class: 'run-pre' }, run.stdout)));
  }
  const errText = run.stderr || run.message;
  if (errText) {
    details.append(el('div', { class: 'run-block' },
      el('p', { class: 'run-label' }, run.stderr ? 'stderr' : 'error'),
      el('pre', { class: 'run-pre is-error' }, errText)));
  }
  if (!run.stdout && !errText) {
    details.append(el('p', { class: 'empty-note small' }, 'No output captured.'));
  }
  return details;
}

function buildTargetCards(summary) {
  const publish = isPlainObject(summary.publish) ? summary.publish : {};
  return el('div', { class: 'targets-block' },
    el('h3', { class: 'subhead' }, 'Targets'),
    el('div', { class: 'target-grid' },
      buildTargetCard('Instagram', publish.instagram),
      buildTargetCard('YouTube', publish.youtube)));
}

function buildTargetCard(network, record) {
  const card = el('article', { class: 'target-card' },
    el('div', { class: 'target-head' },
      el('h4', { class: 'target-name' }, network),
      isPlainObject(record)
        ? badge(statusLabel(record.status), toneFor(record.status))
        : badge('No record', 'muted')));

  if (!isPlainObject(record)) {
    card.append(el('p', { class: 'empty-note small' }, 'No publish record.'));
    return card;
  }

  const dl = el('dl', { class: 'target-dl' });
  const rows = [
    ['Remote ID', str(record.remote_id) || '—'],
    ['Published', formatAbsolute(record.published_at) || '—'],
    ['Attempts', num(record.attempts) !== null ? String(record.attempts) : '—'],
    ['Dry run', record.dry_run === true ? 'Yes' : 'No'],
  ];
  for (const [term, value] of rows) {
    dl.append(el('dt', {}, term), el('dd', {}, value));
  }
  card.append(dl);

  const url = safeExternalUrl(record.url);
  if (url) {
    card.append(el('a', {
      class: 'view-post',
      attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' },
    }, 'View post ↗'));
  }
  if (str(record.error).trim()) {
    card.append(el('p', { class: 'target-error' }, str(record.error).trim()));
  }
  return card;
}

function startApprove() {
  if (!requireToken()) return;
  if (state.approving || state.publishing) return;
  if (!state.detail) return;
  state.approveFormOpen = true;
  state.approveNote = '';
  renderDetailNow();
}

function cancelApprove() {
  state.approveFormOpen = false;
  state.approveNote = '';
  renderDetailNow();
}

async function approveReel() {
  if (!requireToken()) return;
  if (state.approving || state.publishing) return;
  const id = state.reelId;
  if (!id || !state.detail) return;

  const note = state.approveNote.trim();
  state.approveFormOpen = false;
  state.approving = true;
  state.lastRun = null;
  renderDetailNow();

  try {
    const result = await postJson(
      `/api/reels/${encodeURIComponent(id)}/approve`,
      note ? { note } : {},
    );
    state.lastRun = toRun('Approve reel', result);
    announce(result?.ok === false ? 'Approve failed' : 'Reel approved');
  } catch (error) {
    handleActionError(error);
    state.lastRun = errorRun('Approve reel', error);
  } finally {
    state.approving = false;
    state.approveNote = '';
    renderDetailNow();
    await refreshCurrent({ silent: true });
  }
}

async function publishReel(target) {
  if (!requireToken()) return;
  if (state.publishing || state.approving) return;
  if (!state.detail || !state.reelId) return;
  if (!publisherAvailable(state.detail)) {
    announce('Publisher is not installed yet.');
    return;
  }

  if (!releaseAllowed(state.detail, target)) {
    const reasons = releaseBlockers(releaseOf(state.detail), target);
    announce(`Cannot publish: ${reasons.join('; ') || 'blocked by the release checks'}`);
    return;
  }

  const id = state.reelId;
  const dryRun = state.dryRun === true;
  const targetLabel = TARGET_LABELS[target] || target;

  if (!dryRun) {
    const confirmed = window.confirm(
      `Publish reel "${id}" to ${targetLabel} now?\n\n` +
      'This asks the publish CLI to upload the rendered video.',
    );
    if (!confirmed) return;
  }

  state.publishing = target;
  state.publishStartedAt = Date.now();
  state.lastRun = null;
  startElapsedTimer();
  renderDetailNow();

  try {
    const result = await postJson(
      `/api/reels/${encodeURIComponent(id)}/publish`,
      { target, dryRun },
    );
    const label = `Publish to ${targetLabel}${dryRun ? ' (dry run)' : ''}`;
    state.lastRun = toRun(label, result);
    announce(result?.ok === false ? 'Publish failed' : 'Publish finished');
  } catch (error) {
    handleActionError(error);
    state.lastRun = errorRun(`Publish to ${targetLabel}`, error);
  } finally {
    state.publishing = null;
    state.publishStartedAt = 0;
    stopElapsedTimer();
    renderDetailNow();
    await refreshCurrent({ silent: true });
  }
}

/** Shared flow for update and replace: gate, confirm, POST, show the CLI output. */
async function runYoutubeAction(key, { label, confirmText }) {
  if (!requireToken()) return;
  if (state.publishing || state.approving) return;
  if (!state.detail || !state.reelId) return;
  if (!publisherAvailable(state.detail)) {
    announce('Publisher is not installed yet.');
    return;
  }
  const release = releaseOf(state.detail);
  if (release && isPlainObject(release[key]) && release[key].allowed !== true) {
    const reasons = Array.isArray(release[key].blockers) ? release[key].blockers.map(str).filter(Boolean) : [];
    announce(`Cannot ${key}: ${reasons.join('; ') || 'blocked by the release checks'}`);
    return;
  }

  const id = state.reelId;
  const dryRun = state.dryRun === true;
  if (confirmText && !dryRun && !window.confirm(confirmText(id))) return;

  state.publishing = key;
  state.publishStartedAt = Date.now();
  state.lastRun = null;
  startElapsedTimer();
  renderDetailNow();

  try {
    const body = { target: 'youtube', dryRun };
    if (key === 'replace') body.confirm = true;
    const result = await postJson(`/api/reels/${encodeURIComponent(id)}/${key}`, body);
    state.lastRun = toRun(`${label}${dryRun ? ' (dry run)' : ''}`, result);
    announce(result?.ok === false ? `${label} failed` : `${label} finished`);
  } catch (error) {
    handleActionError(error);
    state.lastRun = errorRun(label, error);
  } finally {
    state.publishing = null;
    state.publishStartedAt = 0;
    stopElapsedTimer();
    renderDetailNow();
    await refreshCurrent({ silent: true });
  }
}

function updateReel() {
  return runYoutubeAction('update', { label: 'Update YouTube title/description/thumbnail' });
}

function replaceReel() {
  return runYoutubeAction('replace', {
    label: 'Re-upload to YouTube (replace)',
    confirmText: (id) => `Re-upload reel "${id}" to YouTube and replace the live video?\n\n` +
      'The new video is uploaded first. Only after it succeeds is the previous video deleted ' +
      '(its views, likes and comments are lost, and the URL changes).',
  });
}

function toRun(action, data) {
  const payload = isPlainObject(data) ? data : {};
  return {
    action,
    ok: payload.ok !== false,
    code: typeof payload.code === 'number' ? payload.code : payload.code ?? null,
    stdout: str(payload.stdout),
    stderr: str(payload.stderr),
    message: str(payload.message) || str(payload.error),
  };
}

function errorRun(action, error) {
  return {
    action,
    ok: false,
    code: null,
    stdout: '',
    stderr: '',
    message: messageFor(error),
  };
}

function elapsedText() {
  if (!state.publishStartedAt) return '0:00';
  const total = Math.max(0, Math.floor((Date.now() - state.publishStartedAt) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function startElapsedTimer() {
  stopElapsedTimer();
  state.elapsedTimer = window.setInterval(() => {
    if (!state.publishing) return;
    for (const node of document.querySelectorAll('.publish-elapsed')) {
      node.textContent = `${elapsedText()} elapsed`;
    }
  }, 500);
}

function stopElapsedTimer() {
  if (state.elapsedTimer !== null) {
    window.clearInterval(state.elapsedTimer);
    state.elapsedTimer = null;
  }
}

function handleActionError(error) {
  if (error?.auth) {
    showTokenBanner(AUTH_MESSAGE);
    announce(AUTH_MESSAGE);
  } else if (error instanceof NetworkFailure) {
    setConnection(false, messageFor(error));
  }
  announce(messageFor(error));
}

/* ------------------------------------------------------------------------- */
/* Modal: prompt + review viewers                                            */
/* ------------------------------------------------------------------------- */

function openModal({ title, ariaLabel, trigger = null }) {
  closeModal({ restoreFocus: false });
  const opener = trigger instanceof HTMLElement
    ? trigger
    : (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const closeBtn = el('button', {
    class: 'modal-close',
    attrs: { type: 'button', 'aria-label': 'Close viewer' },
    on: { click: () => closeModal() },
  }, '×');
  const body = el('div', { class: 'modal-body' });
  const dialog = el('div', {
    class: 'modal',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': ariaLabel || title },
  },
  el('div', { class: 'modal-head' },
    el('h2', { class: 'modal-title' }, title),
    closeBtn),
  body);

  const backdrop = el('div', { class: 'modal-backdrop' }, dialog);
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeModal();
  });

  dom.modalRoot.replaceChildren(backdrop);
  document.body.classList.add('modal-open');
  state.modal = { backdrop, dialog, body, closeBtn, trigger: opener };
  window.requestAnimationFrame(() => closeBtn.focus({ preventScroll: true }));
  return state.modal;
}

function closeModal({ restoreFocus = true } = {}) {
  const modal = state.modal;
  if (!modal) return;
  state.modal = null;
  modal.backdrop.remove();
  document.body.classList.remove('modal-open');
  if (restoreFocus && modal.trigger && modal.trigger.isConnected) {
    modal.trigger.focus({ preventScroll: true });
  }
}

function trapFocus(event, dialog) {
  const focusable = [...dialog.querySelectorAll(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  )].filter((node) => !node.disabled && node.getClientRects().length > 0);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function openFileViewer(ref, kind, trigger = null) {
  const fileKind = kind || str(ref.kind) || (str(ref.rel).toLowerCase().endsWith('.json') ? 'review' : 'prompt');
  const name = str(ref.name).trim() || str(ref.rel).trim() || 'File';
  const rel = str(ref.rel).trim();
  if (!rel) return;

  if (fileKind === 'review') {
    const modal = openModal({ title: name, ariaLabel: `Review file ${name}`, trigger });
    const body = modal.body;
    body.append(el('p', { class: 'modal-loading' },
      el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
      el('span', {}, 'Loading review…')));
    loadFileText(rel).then((text) => {
      if (state.modal?.body !== body) return;
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!isPlainObject(data)) {
        body.replaceChildren(
          el('p', { class: 'empty-note' }, 'Could not parse this review as JSON. Showing the raw file.'),
          el('pre', { class: 'raw-pre' }, text));
        return;
      }
      body.replaceChildren();
      renderReview(body, data);
    }).catch((error) => {
      if (state.modal?.body !== body) return;
      body.replaceChildren(el('p', { class: 'modal-error' }, messageFor(error)));
    });
    return;
  }

  const modal = openModal({ title: name, ariaLabel: `Prompt file ${name}`, trigger });
  const body = modal.body;
  body.append(el('p', { class: 'modal-loading' },
    el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
    el('span', {}, 'Loading prompt…')));
  loadFileText(rel).then((text) => {
    if (state.modal?.body !== body) return;
    body.replaceChildren(el('pre', { class: 'raw-pre prompt-pre' }, text));
  }).catch((error) => {
    if (state.modal?.body !== body) return;
    body.replaceChildren(el('p', { class: 'modal-error' }, messageFor(error)));
  });
}

function renderReview(body, data) {
  let recognized = false;
  const meta = el('div', { class: 'review-meta' });
  if (str(data.verdict).trim()) {
    recognized = true;
    meta.append(badge(statusLabel(data.verdict), toneFor(data.verdict)));
  }
  const reviewer = data.reviewer_model ?? data.reviewerModel ?? data.model;
  if (reviewer !== undefined && reviewer !== null && displayText(reviewer).trim()) {
    recognized = true;
    meta.append(el('span', { class: 'reviewer mono' }, `reviewer: ${displayText(reviewer)}`));
  }
  if (meta.children.length) body.append(meta);

  const summary = data.summary ?? data.overview ?? data.retelling;
  if (typeof summary === 'string' && summary.trim()) {
    recognized = true;
    body.append(el('p', { class: 'review-summary' }, summary));
  }

  if (isPlainObject(data.scores) && Object.keys(data.scores).length) {
    recognized = true;
    body.append(el('h3', { class: 'subhead' }, 'Scores'));
    const table = el('table', { class: 'scores-table' },
      el('caption', { class: 'sr-only' }, 'Review scores'),
      el('thead', {}, el('tr', {},
        el('th', { attrs: { scope: 'col' } }, 'Criterion'),
        el('th', { attrs: { scope: 'col' } }, 'Score'))),
      el('tbody', {}, ...Object.entries(data.scores).map(([key, value]) => {
        return el('tr', {},
          el('th', { attrs: { scope: 'row' } }, statusLabel(key)),
          el('td', {}, displayText(value)));
      })));
    body.append(el('div', { class: 'table-scroll' }, table));
  }

  if (Array.isArray(data.defects) && data.defects.length) {
    recognized = true;
    body.append(el('h3', { class: 'subhead' }, `Defects (${data.defects.length})`));
    for (const defect of data.defects) {
      body.append(buildDefect(defect));
    }
  }

  if (Array.isArray(data.line_fixes) && data.line_fixes.length) {
    recognized = true;
    body.append(el('h3', { class: 'subhead' }, 'Line fixes'));
    body.append(el('ul', { class: 'line-fixes' },
      ...data.line_fixes.map(lineFixNode)));
  }

  const rawPre = el('pre', {
    class: 'raw-pre review-raw',
    attrs: { id: 'review-raw-json' },
    hidden: recognized,
  }, JSON.stringify(data, null, 2));
  const rawButton = el('button', {
    class: 'btn btn-small raw-toggle',
    attrs: {
      type: 'button',
      'aria-expanded': String(!recognized),
      'aria-controls': 'review-raw-json',
    },
    on: {
      click: () => {
        const open = rawPre.hidden;
        rawPre.hidden = !open;
        rawButton.setAttribute('aria-expanded', String(open));
      },
    },
  }, 'Raw JSON');

  if (!recognized) {
    body.append(el('p', { class: 'empty-note' },
      'Unrecognized review shape. Showing the raw JSON below.'));
  }
  body.append(el('div', { class: 'raw-toggle-row' }, rawButton), rawPre);
}

function lineFixNode(fix) {
  if (!isPlainObject(fix)) return el('li', {}, displayText(fix));
  const item = el('li', {});
  const ref = str(fix.line_ref).trim();
  const current = str(fix.current) || displayText(fix.current);
  const replacement = str(fix.replacement) || displayText(fix.replacement);
  const reason = str(fix.reason);
  if (ref) item.append(el('span', { class: 'mono' }, `${ref}: `));
  if (current.trim()) item.append(el('span', {}, `"${current}"`));
  if (replacement.trim()) item.append(el('span', { class: 'muted' }, ` -> ${replacement}`));
  if (reason.trim()) item.append(el('div', { class: 'muted' }, reason.trim()));
  if (!item.childNodes.length) item.textContent = displayText(fix);
  return item;
}

function buildDefect(defect) {
  if (!isPlainObject(defect)) {
    return el('article', { class: 'defect-card' },
      el('p', { class: 'defect-message' }, displayText(defect)));
  }
  const severity = str(defect.severity).trim();
  const tone = severity === 'blocking'
    ? 'failed'
    : (severity === 'non_blocking' ? 'waiting' : toneFor(severity));
  const head = el('div', { class: 'defect-head' });
  if (severity) head.append(badge(statusLabel(severity), tone));
  if (str(defect.owning_stage).trim()) {
    head.append(el('span', { class: 'defect-meta' },
      `owner: ${str(defect.owning_stage).trim()}`));
  }
  if (str(defect.location).trim()) {
    head.append(el('span', { class: 'defect-meta mono' }, str(defect.location).trim()));
  }

  const card = el('article', { class: 'defect-card' });
  if (head.children.length) card.append(head);
  const message = defect.message ?? defect.summary;
  if (displayText(message).trim()) {
    card.append(el('p', { class: 'defect-message' }, displayText(message)));
  }
  if (defect.evidence !== undefined && defect.evidence !== null && displayText(defect.evidence).trim()) {
    const evidence = displayText(defect.evidence);
    card.append(el('div', { class: 'defect-evidence' },
      el('span', { class: 'fact-label' }, 'evidence'),
      evidence.includes('\n')
        ? el('pre', { class: 'evidence-pre' }, evidence)
        : el('p', {}, evidence)));
  }
  return card;
}

/* ------------------------------------------------------------------------- */
/* Loading + error states                                                    */
/* ------------------------------------------------------------------------- */

function renderLoading(message) {
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('div', { class: 'loading-panel', attrs: { role: 'status' } },
      el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
      el('span', {}, message))));
}

function renderDashboardError(error) {
  state.dashEls = null;
  const retry = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'button' },
    on: { click: () => refreshCurrent({ silent: false }) },
  }, 'Try again');
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('div', { class: 'view-head' },
      el('div', { class: 'view-heading' },
        el('p', { class: 'eyebrow' }, 'Pipeline overview'),
        el('h1', { class: 'view-title' }, 'Reels'))),
    el('div', { class: 'empty-state' },
      el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
      el('h2', { class: 'empty-title' }, "Can't load reels"),
      el('p', { class: 'empty-copy' }, messageFor(error)),
      retry)));
}

function renderDetailError(error) {
  const retry = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'button' },
    on: { click: () => refreshCurrent({ silent: false }) },
  }, 'Try again');
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('a', { class: 'back-link', attrs: { href: '#/' } }, '← All reels'),
    el('div', { class: 'empty-state' },
      el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
      el('h1', { class: 'empty-title' }, "Can't load this reel"),
      el('p', { class: 'empty-copy' }, messageFor(error)),
      retry)));
}

/* ------------------------------------------------------------------------- */
/* Boot                                                                      */
/* ------------------------------------------------------------------------- */

function startTicker() {
  window.setInterval(() => {
    updateUpdatedLabel();
    if (document.visibilityState === 'visible') updateAgoLabels();
  }, 1000);
}

function init() {
  if (state.token) dom.tokenBanner.hidden = true;
  else dom.tokenBanner.hidden = false;

  dom.refresh.addEventListener('click', () => refreshCurrent({ silent: false }));
  dom.networkRetry.addEventListener('click', () => refreshCurrent({ silent: false }));

  document.addEventListener('keydown', (event) => {
    if (!state.modal) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    } else if (event.key === 'Tab') {
      trapFocus(event, state.modal.dialog);
    }
  });

  window.addEventListener('hashchange', onRoute);
  document.addEventListener('visibilitychange', onVisibilityChange);

  startTicker();
  onRoute();
}

init();
