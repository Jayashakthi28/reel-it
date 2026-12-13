/* reel-it portal — local review & publish desk (plain DOM, safe text only) */

const TOKEN_KEY = 'reelit.portal.token';
const POLL_MS = 5000;
const FLASH_MS = 1200;
const TOKEN_MESSAGE = 'Token missing — open the portal link again to get a valid session.';
const AUTH_MESSAGE = 'Session expired or invalid — open the portal link again to get a valid session.';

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
  waiting: 'waiting', pending: 'waiting', ready: 'waiting', ready_for_review: 'waiting', scheduled: 'waiting',
  failed: 'failed', error: 'failed', blocking: 'failed', needs_fixes: 'failed',
  dropped: 'dropped',
  not_published: 'muted', skipped: 'muted', unknown: 'muted',
};

const dom = {
  main: document.getElementById('main'),
  tokenBanner: document.getElementById('token-banner'),
  tokenBannerText: document.getElementById('token-banner-text'),
  tokenEntry: document.getElementById('token-entry'),
  tokenInput: document.getElementById('token-input'),
  tokenSubmit: document.getElementById('token-submit'),
  networkBanner: document.getElementById('network-banner'),
  networkBannerText: document.getElementById('network-banner-text'),
  networkRetry: document.getElementById('network-retry'),
  refresh: document.getElementById('refresh-button'),
  connection: document.getElementById('connection'),
  connectionLabel: document.getElementById('connection-label'),
  updatedAt: document.getElementById('updated-at'),
  live: document.getElementById('live-region'),
  modalRoot: document.getElementById('modal-root'),
  navLinks: document.querySelectorAll('[data-nav]'),
  stickyActionBar: document.getElementById('sticky-action-bar'),
  stickyApprove: document.getElementById('sticky-approve'),
  stickyReject: document.getElementById('sticky-reject'),
  stickyFeedback: document.getElementById('sticky-feedback'),
  stickyPublish: document.getElementById('sticky-publish'),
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
  rejectFormOpen: false,
  rejectReason: '',
  requestChangesFormOpen: false,
  requestChangesNote: '',
  publishing: null,
  publishStartedAt: 0,
  elapsedTimer: null,
  dryRun: false,
  publishAt: '',
  insights: null,
  insightsFeature: 'time_bucket',
  insightsFingerprint: '',
  insightsBusy: null,
  models: null,
  modelsFingerprint: '',
  modelsSort: { key: 'composite', dir: 'desc' },
  team: null,
  teamFingerprint: '',
  plan: null,
  planFingerprint: '',
  feedbackDraft: { rating: 0, text: '', tags: '' },
  feedbackBusy: false,
  feedbackMessage: null,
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

function stagePersona(stage) {
  const persona = str(stage?.persona).trim();
  const icon = str(stage?.icon).trim();
  const id = str(stage?.id).trim();
  return {
    persona,
    icon,
    id,
    label: persona ? `${icon ? `${icon} ` : ''}${persona}` : id,
  };
}

function stageIdTag(id, className = '') {
  const text = str(id).trim();
  if (!text) return null;
  return el('span', {
    class: `stage-id-tag mono${className ? ` ${className}` : ''}`,
    attrs: { title: `Stage id ${text}` },
  }, text);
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
      localStorage.setItem(TOKEN_KEY, fromUrl);
      params.delete('token');
      const query = params.toString();
      const clean = `${location.pathname}${query ? `?${query}` : ''}${location.hash}`;
      history.replaceState(history.state, '', clean);
      return fromUrl;
    }
    return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || '';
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
  if (response.status === 401 || response.status === 403) {
    // Clear stored tokens so the user is prompted to reopen the link
    try {
      sessionStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* ignore storage errors */
    }
    state.token = '';
    throw new ApiError(AUTH_MESSAGE, response.status, data, true);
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
    // Clear stored tokens so the user is prompted to reopen the link
    try {
      sessionStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* ignore storage errors */
    }
    state.token = '';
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
  if (response.status === 401 || response.status === 403) {
    try {
      sessionStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(TOKEN_KEY);
    } catch {
      /* ignore storage errors */
    }
    state.token = '';
    throw new Error(AUTH_MESSAGE);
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

function showTokenBanner(message, showEntry = true) {
  dom.tokenBannerText.textContent = message || TOKEN_MESSAGE;
  dom.tokenBanner.hidden = false;
  dom.tokenEntry.hidden = !showEntry;
  dom.tokenInput.value = '';
  dom.tokenBanner.classList.remove('is-pulsing');
  void dom.tokenBanner.offsetWidth;
  dom.tokenBanner.classList.add('is-pulsing');
  window.setTimeout(() => dom.tokenBanner.classList.remove('is-pulsing'), 1300);
  if (showEntry) {
    window.setTimeout(() => dom.tokenInput.focus({ preventScroll: true }), 100);
  }
}

function useEnteredToken(token) {
  if (!token || !token.trim()) return false;
  const cleanToken = token.trim();
  state.token = cleanToken;
  sessionStorage.setItem(TOKEN_KEY, cleanToken);
  localStorage.setItem(TOKEN_KEY, cleanToken);
  dom.tokenBanner.hidden = true;
  dom.tokenEntry.hidden = true;
  announce('Token accepted. Retrying…');
  refreshCurrent({ silent: false });
  return true;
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
  if (hash === '#/insights' || hash === '#/insights/') return { view: 'insights' };
  if (hash === '#/models' || hash === '#/models/') return { view: 'models' };
  if (hash === '#/team' || hash === '#/team/') return { view: 'team' };
  if (hash === '#/plan' || hash === '#/plan/') return { view: 'plan' };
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

  for (const link of dom.navLinks) {
    const active = link.dataset.nav === route.view;
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }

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
    state.insights = null;
    state.insightsFingerprint = '';
    state.insightsBusy = null;
    state.models = null;
    state.modelsFingerprint = '';
    state.team = null;
    state.teamFingerprint = '';
    state.plan = null;
    state.planFingerprint = '';
    state.feedbackDraft = { rating: 0, text: '', tags: '' };
    state.feedbackBusy = false;
    state.feedbackMessage = null;
    window.scrollTo({ top: 0, behavior: 'auto' });

    if (state.view === 'dashboard' && state.reels) {
      renderDashboardData();
    } else if (state.view === 'dashboard') {
      renderLoading('Loading reels…');
    } else if (state.view === 'insights') {
      renderLoading('Loading insights…');
    } else if (state.view === 'models') {
      renderLoading('Loading model scoreboard…');
    } else if (state.view === 'team') {
      renderLoading('Loading the crew…');
    } else if (state.view === 'plan') {
      renderLoading('Loading the content plan…');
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
    } else if (state.view === 'insights') {
      await loadInsights(seq, controller.signal);
    } else if (state.view === 'models') {
      await loadModels(seq, controller.signal);
    } else if (state.view === 'team') {
      await loadTeam(seq, controller.signal);
    } else if (state.view === 'plan') {
      await loadPlan(seq, controller.signal);
    }
    if (seq !== state.requestSeq) return;
    setConnection(true);
    markUpdated();
  } catch (error) {
    if (error?.name === 'AbortError' || seq !== state.requestSeq) return;
    // Only an unreachable server is "offline"; an HTTP error still answered.
    if (error instanceof NetworkFailure) {
      setConnection(false, messageFor(error));
    } else {
      setConnection(true);
      if (error?.auth) {
        showTokenBanner(AUTH_MESSAGE, true);
        announce(AUTH_MESSAGE);
      }
    }
    if (state.view === 'dashboard' && !state.reels) {
      renderDashboardError(error);
    } else if (state.view === 'detail' && !state.detail) {
      renderDetailError(error);
    } else if (state.view === 'insights' && !state.insights) {
      renderInsightsError(error);
    } else if (state.view === 'models' && !state.models) {
      renderModelsError(error);
    } else if (state.view === 'team' && !state.team) {
      renderTeamError(error);
    } else if (state.view === 'plan' && !state.plan) {
      renderPlanError(error);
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
  const current = stage && typeof stage === 'object' ? stagePersona(stage) : null;
  const stagePill = current
    ? el('span', {
      class: `stage-pill tone-${toneFor(stage.status)}`,
      attrs: { title: `Current stage: ${current.label || current.id} (${current.id}) — ${statusLabel(stage.status)}` },
    }, `${current.label || 'Stage'} · ${str(stage.status).replace(/[_-]+/g, ' ')}`)
    : el('span', { class: 'stage-pill is-muted' }, 'No active stage');

  const idLine = el('span', { class: 'reel-id mono', attrs: { title: 'Reel id' } }, id || 'no id');

  const progress = isPlainObject(summary.stageProgress) ? summary.stageProgress : {};
  const done = Math.max(0, num(progress.done) ?? 0);
  const total = Math.max(0, num(progress.total) ?? 0);
  const progressBlock = buildProgress(done, total, primary);

  const pubs = el('div', { class: 'pub-row' },
    buildPublishBadge('Instagram', 'IG', summary.publish?.instagram),
    buildPublishBadge('YouTube', 'YT', summary.publish?.youtube));

  const statsRow = buildCardStats(summary.stats);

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
  statsRow,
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
    data.performance,
    data.feedback,
    data.insightsError,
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
  const focus = captureFocus();
  renderDetailView();
  window.scrollTo({ top: scrollY, behavior: 'auto' });
  restoreFocus(focus);
}

/** Keep a focused form field (by id) and its caret across a full re-render. */
function captureFocus() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !active.id || !dom.main.contains(active)) return null;
  const caret = typeof active.selectionStart === 'number'
    ? [active.selectionStart, active.selectionEnd]
    : null;
  return { id: active.id, caret };
}

function restoreFocus(saved) {
  if (!saved) return;
  const node = document.getElementById(saved.id);
  if (!node || !dom.main.contains(node)) return;
  node.focus({ preventScroll: true });
  if (saved.caret && typeof node.setSelectionRange === 'function') {
    try {
      node.setSelectionRange(saved.caret[0], saved.caret[1]);
    } catch {
      /* not a text field */
    }
  }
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
        buildMedia(detail),
        buildPerformance(detail),
        buildFeedback(detail)),
      el('div', { class: 'detail-side' },
        buildPublishPanel(detail))));

  dom.main.replaceChildren(view);

  updateStickyActionBar(detail);

  if (state.approveFormOpen) {
    window.requestAnimationFrame(() => {
      const input = dom.main.querySelector('.note-input');
      if (input) input.focus({ preventScroll: true });
    });
  }
}

function updateStickyActionBar(detail) {
  if (!dom.stickyActionBar) return;
  const summary = isPlainObject(detail.summary) ? detail.summary : {};
  const approval = isPlainObject(summary.approval) ? summary.approval : {};
  const publisher = isPlainObject(detail.publisher) ? detail.publisher : {};
  const available = publisherAvailable(detail);
  const stateStr = approval.state || (approval.approved ? 'approved' : null);
  const isApproved = stateStr === 'approved';
  const isRejected = stateStr === 'rejected';
  const isChangesRequested = stateStr === 'changes_requested';
  const busy = Boolean(state.publishing || state.approving);

  // Show on detail view only, hide on dashboard/other views
  if (state.view !== 'detail') {
    dom.stickyActionBar.hidden = true;
    return;
  }

  dom.stickyActionBar.hidden = false;

  // Approve button
  dom.stickyApprove.disabled = Boolean(busy || !available || isApproved || isRejected || isChangesRequested);
  dom.stickyApprove.textContent = state.approving ? 'Approving…' : 'Approve';
  dom.stickyApprove.onclick = startApprove;

  // Reject button
  dom.stickyReject.disabled = Boolean(busy || isRejected);
  dom.stickyReject.textContent = 'Reject';
  dom.stickyReject.onclick = startReject;

  // Feedback button - opens feedback form section
  dom.stickyFeedback.disabled = busy;
  dom.stickyFeedback.textContent = 'Feedback';
  dom.stickyFeedback.onclick = () => {
    const feedbackSection = document.querySelector('.feedback-form');
    if (feedbackSection) {
      feedbackSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      const input = feedbackSection.querySelector('.star');
      if (input) input.focus({ preventScroll: true });
    }
  };

  // Publish button - opens publish panel
  dom.stickyPublish.disabled = Boolean(busy || !available);
  dom.stickyPublish.textContent = 'Publish';
  dom.stickyPublish.onclick = () => {
    const publishPanel = document.querySelector('.publish-panel');
    if (publishPanel) {
      publishPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };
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
  const persona = stagePersona(stage);
  const tone = toneFor(stage.status);
  const duration = stageDuration(stage);
  const round = num(stage.round);

  const heading = el('h3', { class: 'stage-title' },
    el('span', {
      class: 'stage-persona',
      attrs: { title: `Stage ${stageId}` },
    }, persona.label || stageId),
    stageIdTag(stageId),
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

  if (str(stage.summary).trim()) {
    card.append(el('p', { class: 'stage-summary' }, str(stage.summary).trim()));
  }
  const checks = Array.isArray(stage.checks)
    ? stage.checks.filter((item) => typeof item === 'string' && item.trim())
    : [];
  if (checks.length) {
    card.append(el('details', { class: 'stage-checks' },
      el('summary', {}, `What ${persona.persona || 'this role'} checks`),
      el('ul', {}, ...checks.map((item) => el('li', {}, item)))));
  }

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
  const stateStr = approval.state || (approved ? 'approved' : null);
  const isRejected = stateStr === 'rejected';
  const isChangesRequested = stateStr === 'changes_requested';
  const isApproved = stateStr === 'approved';

  const block = el('div', { class: 'approval-block' },
    el('h3', { class: 'subhead' }, 'Approval'),
    el('div', { class: 'approval-line' },
      badge(
        isApproved ? 'Approved' : isRejected ? 'Rejected' : isChangesRequested ? 'Changes requested' : 'Not approved',
        isApproved ? 'passed' : isRejected ? 'failed' : isChangesRequested ? 'waiting' : 'muted'
      ),
      (isApproved && str(approval.approved_at).trim())
        ? agoEl(approval.approved_at, 'approval-date muted')
        : (str(approval.updated_at).trim()
          ? agoEl(approval.updated_at, 'approval-date muted')
          : null)));

  if (isRejected && str(approval.reason).trim()) {
    block.append(el('p', { class: 'approval-note' }, `Rejected: ${str(approval.reason).trim()}`));
  } else if (isChangesRequested && str(approval.note).trim()) {
    block.append(el('p', { class: 'approval-note' }, `Changes requested: ${str(approval.note).trim()}`));
  } else if (str(approval.note).trim()) {
    block.append(el('p', { class: 'approval-note' }, str(approval.note).trim()));
  } else {
    block.append(el('p', { class: 'empty-note small' }, 'No approval note.'));
  }

  const actions = el('div', { class: 'approve-actions' });

  const approveButton = el('button', {
    class: 'btn btn-primary',
    attrs: {
      type: 'button',
      title: available ? '' : 'Publisher is not installed yet.',
    },
    disabled: Boolean(state.approving || state.publishing || !available || isApproved || isRejected || isChangesRequested),
    on: { click: startApprove },
  }, state.approving ? 'Approving…' : 'Approve reel');

  actions.append(approveButton);

  if (!isApproved && !state.approving && !state.publishing && available) {
    const rejectButton = el('button', {
      class: 'btn btn-danger',
      attrs: { type: 'button', title: 'Reject this reel (cannot publish unless approved again)' },
      disabled: Boolean(state.publishing || isRejected),
      on: { click: startReject },
    }, 'Reject');

    const requestChangesButton = el('button', {
      class: 'btn',
      attrs: { type: 'button', title: 'Request changes with a required note' },
      disabled: Boolean(state.publishing || isChangesRequested),
      on: { click: startRequestChanges },
    }, 'Request changes');

    actions.append(rejectButton, requestChangesButton);
  }

  block.append(actions);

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

  if (state.rejectFormOpen) {
    const input = el('input', {
      class: 'note-input',
      attrs: {
        type: 'text',
        maxlength: '500',
        placeholder: 'Optional rejection reason',
        'aria-label': 'Rejection reason',
      },
      value: state.rejectReason,
      on: {
        input: (event) => {
          state.rejectReason = event.target.value;
        },
        keydown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            rejectReel();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelReject();
          }
        },
      },
    });
    block.append(el('div', { class: 'approve-form' },
      input,
      el('button', {
        class: 'btn btn-danger',
        attrs: { type: 'button' },
        disabled: Boolean(state.approving || state.publishing),
        on: { click: rejectReel },
      }, 'Confirm reject'),
      el('button', {
        class: 'btn btn-quiet',
        attrs: { type: 'button' },
        on: { click: cancelReject },
      }, 'Cancel')));
  }

  if (state.requestChangesFormOpen) {
    const input = el('input', {
      class: 'note-input',
      attrs: {
        type: 'text',
        maxlength: '500',
        placeholder: 'Required: describe what needs to change',
        'aria-label': 'Changes requested note',
      },
      value: state.requestChangesNote,
      on: {
        input: (event) => {
          state.requestChangesNote = event.target.value;
        },
        keydown: (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            requestChangesReel();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            cancelRequestChanges();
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
        on: { click: requestChangesReel },
      }, 'Confirm request changes'),
      el('button', {
        class: 'btn btn-quiet',
        attrs: { type: 'button' },
        on: { click: cancelRequestChanges },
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
  block.append(buildScheduleRow(available, busy));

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

/** Optional schedule time: YouTube uploads private with publishAt; Instagram stores a pending entry. */
function buildScheduleRow(available, busy) {
  const disabled = Boolean(busy || !available);
  const input = el('input', {
    class: 'schedule-input',
    attrs: { type: 'datetime-local', id: 'publish-at', step: '60', 'aria-describedby': 'publish-at-help' },
    disabled,
    on: {
      change: (event) => {
        state.publishAt = str(event.target.value);
        renderDetailNow();
      },
    },
  });
  input.value = state.publishAt;
  const clear = el('button', {
    class: 'btn btn-small',
    attrs: { type: 'button', title: 'Publish now instead' },
    disabled: disabled || !state.publishAt,
    on: { click: () => { state.publishAt = ''; renderDetailNow(); } },
  }, 'Now');
  const at = scheduleIso();
  const help = state.publishAt
    ? (at ? `Schedules for ${formatAbsolute(at)} (this browser's time zone). YouTube uploads private and goes public then; Instagram is stored as pending and posted by \`publish run-scheduled\` (cron/launchd).`
      : 'Pick a time at least a minute in the future.')
    : 'Leave empty to publish now. Pick a time to schedule (posting-time experiments).';
  return el('div', { class: `schedule-row${disabled ? ' is-disabled' : ''}` },
    el('label', { attrs: { for: 'publish-at' } }, 'Schedule'),
    input,
    clear,
    el('p', { class: 'perf-footnote muted', attrs: { id: 'publish-at-help' } }, help));
}

/** The chosen schedule time as an ISO string, or '' (now) / null (invalid or past). */
function scheduleIso() {
  if (!state.publishAt) return '';
  const date = new Date(state.publishAt);
  if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now() + 60_000) return null;
  return date.toISOString();
}

function buildRunConsole(emptyText = 'No CLI runs yet. Approve or publish to see output.') {
  const details = el('details', { class: 'run-console', open: state.runOpen });
  details.addEventListener('toggle', () => {
    state.runOpen = details.open;
  });

  if (!state.lastRun) {
    details.append(el('summary', { class: 'run-summary' },
      el('span', { class: 'run-action' }, 'CLI output'),
      el('span', { class: 'run-code mono muted' }, 'no runs yet')));
    details.append(el('p', { class: 'empty-note small' }, emptyText));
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
    ...(str(record.scheduled_for) ? [['Scheduled for', formatAbsolute(record.scheduled_for)]] : []),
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

function startReject() {
  if (!requireToken()) return;
  if (state.approving || state.publishing) return;
  if (!state.detail) return;
  state.rejectFormOpen = true;
  state.rejectReason = '';
  renderDetailNow();
}

function cancelReject() {
  state.rejectFormOpen = false;
  state.rejectReason = '';
  renderDetailNow();
}

async function rejectReel() {
  if (!requireToken()) return;
  if (state.approving || state.publishing) return;
  const id = state.reelId;
  if (!id || !state.detail) return;

  const reason = state.rejectReason.trim();
  state.rejectFormOpen = false;
  state.approving = true;
  state.lastRun = null;
  renderDetailNow();

  try {
    const result = await postJson(
      `/api/reels/${encodeURIComponent(id)}/reject`,
      reason ? { reason } : {},
    );
    state.lastRun = toRun('Reject reel', result);
    announce(result?.ok === false ? 'Reject failed' : 'Reel rejected');
  } catch (error) {
    handleActionError(error);
    state.lastRun = errorRun('Reject reel', error);
  } finally {
    state.approving = false;
    state.rejectReason = '';
    renderDetailNow();
    await refreshCurrent({ silent: true });
  }
}

function startRequestChanges() {
  if (!requireToken()) return;
  if (state.approving || state.publishing) return;
  if (!state.detail) return;
  state.requestChangesFormOpen = true;
  state.requestChangesNote = '';
  renderDetailNow();
}

function cancelRequestChanges() {
  state.requestChangesFormOpen = false;
  state.requestChangesNote = '';
  renderDetailNow();
}

async function requestChangesReel() {
  if (!requireToken()) return;
  if (state.approving || state.publishing) return;
  const id = state.reelId;
  if (!id || !state.detail) return;

  const note = state.requestChangesNote.trim();
  if (!note) {
    announce('Note is required for request changes');
    return;
  }
  state.requestChangesFormOpen = false;
  state.approving = true;
  state.lastRun = null;
  renderDetailNow();

  try {
    const result = await postJson(
      `/api/reels/${encodeURIComponent(id)}/request-changes`,
      { note },
    );
    state.lastRun = toRun('Request changes', result);
    announce(result?.ok === false ? 'Request changes failed' : 'Changes requested');
  } catch (error) {
    handleActionError(error);
    state.lastRun = errorRun('Request changes', error);
  } finally {
    state.approving = false;
    state.requestChangesNote = '';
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
  const at = scheduleIso();
  if (at === null) {
    announce('Pick a schedule time at least a minute in the future, or clear it to publish now.');
    return;
  }

  if (!dryRun) {
    const confirmed = window.confirm(at
      ? `Schedule reel "${id}" on ${targetLabel} for ${formatAbsolute(at)}?\n\n` +
        'YouTube: uploads now as private and goes public at that time. Instagram: stored as pending; publish run-scheduled posts it when due.'
      : `Publish reel "${id}" to ${targetLabel} now?\n\n` +
        'This asks the publish CLI to upload the rendered video.');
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
      at ? { target, dryRun, at } : { target, dryRun },
    );
    const label = `${at ? 'Schedule' : 'Publish'} to ${targetLabel}${dryRun ? ' (dry run)' : ''}`;
    if (at && result?.ok !== false && !dryRun) state.publishAt = '';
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

function startElapsedTimer(isBusy = () => Boolean(state.publishing)) {
  stopElapsedTimer();
  state.elapsedTimer = window.setInterval(() => {
    if (!isBusy()) return;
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
    showTokenBanner(AUTH_MESSAGE, true);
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
/* Insights: per-reel performance, feedback, account page                    */
/* ------------------------------------------------------------------------- */

const PLATFORM_LABELS = { instagram: 'Instagram', youtube: 'YouTube' };
const PLATFORM_SHORT = { instagram: 'IG', youtube: 'YT' };

const METRIC_DEFS = [
  { key: 'views', label: 'Views', format: 'count' },
  { key: 'likes', label: 'Likes', format: 'count' },
  { key: 'comments', label: 'Comments', format: 'count' },
  { key: 'shares', label: 'Shares', format: 'count' },
  { key: 'saves', label: 'Saves', format: 'count' },
  { key: 'avg_view_pct', label: 'Avg % viewed', format: 'percent100' },
  { key: 'avg_watch_sec', label: 'Avg watch', format: 'seconds' },
  { key: 'skip_rate', label: 'Skip rate', format: 'plain' },
  { key: 'reach', label: 'Reach', format: 'count' },
];

const RATE_DEFS = [
  { key: 'likes_per_view', label: 'Likes / view', format: 'ratio' },
  { key: 'comments_per_view', label: 'Comments / view', format: 'ratio' },
  { key: 'shares_per_view', label: 'Shares / view', format: 'ratio' },
  { key: 'saves_per_view', label: 'Saves / view', format: 'ratio' },
  { key: 'view_pct', label: 'Avg % viewed', format: 'percent100' },
  { key: 'skip_rate', label: 'Skip rate', format: 'plain' },
];

const SOURCE_TONES = { human: 'passed', metrics: 'running', comments: 'waiting', mixed: 'muted' };
const LEARNING_STATUS_ORDER = ['active', 'proposed', 'retired'];
const VALID_REEL_ID = /^[a-z0-9][a-z0-9-]*$/;

function formatValue(value, format) {
  const n = num(value);
  if (n === null) return '—';
  switch (format) {
    case 'count': return n.toLocaleString();
    case 'ratio': return `${(n * 100).toFixed(2)}%`;
    case 'percent100': return `${n.toFixed(1)}%`;
    case 'seconds': return `${n.toFixed(1)}s`;
    default: return Number.isInteger(n) ? String(n) : n.toFixed(2);
  }
}

function formatAge(hours) {
  const h = num(hours);
  if (h === null) return '—';
  if (h < 48) return `${Math.round(h)}h`;
  return `${(h / 24).toFixed(h < 240 ? 1 : 0)}d`;
}

function reelLink(id, label) {
  const text = label || id;
  if (typeof id !== 'string' || !VALID_REEL_ID.test(id)) return el('span', { class: 'mono' }, text || '—');
  return el('a', { class: `reel-link${text === id ? ' mono' : ''}`, attrs: { href: `#/reel/${encodeURIComponent(id)}` } }, text);
}

/* Dashboard card: compact latest counts per platform. */
function buildCardStats(stats) {
  if (!isPlainObject(stats)) return null;
  const items = [];
  for (const platform of ['instagram', 'youtube']) {
    const s = stats[platform];
    if (!isPlainObject(s)) continue;
    items.push(el('span', {
      class: 'card-stat',
      attrs: { title: `${PLATFORM_LABELS[platform]}: latest snapshot at ${formatAge(s.age_hours)}` },
    },
    el('span', { class: 'card-stat-net' }, PLATFORM_SHORT[platform]),
    el('span', { class: 'card-stat-val' }, `${formatValue(s.views, 'count')} views`),
    el('span', { class: 'card-stat-val muted' }, `${formatValue(s.likes, 'count')} likes`)));
  }
  return items.length ? el('div', { class: 'card-stats' }, ...items) : null;
}

/* Reel detail: Performance. */
function buildPerformance(detail) {
  const perf = isPlainObject(detail.performance) ? detail.performance : null;
  const platforms = perf && Array.isArray(perf.platforms) ? perf.platforms.filter(isPlainObject) : [];
  const withData = platforms.filter((p) => num(p.snapshot_count) > 0).length;
  const section = el('section', {
    class: 'panel performance-panel',
    attrs: { 'aria-labelledby': 'performance-heading' },
  }, sectionHead('Insights', 'Performance', 'performance-heading',
    withData ? `${withData} ${withData === 1 ? 'platform' : 'platforms'} with data` : ''));

  if (str(detail.insightsError)) {
    section.append(el('p', { class: 'target-error' }, `Could not read insights: ${detail.insightsError}`));
    return section;
  }
  if (!perf) {
    section.append(el('p', { class: 'empty-note' }, 'No insights data available.'));
    return section;
  }
  if (str(perf.config_error)) {
    section.append(el('p', { class: 'release-mode' }, `Insights config problem (defaults used): ${perf.config_error}`));
  }
  const shown = platforms.filter((p) => p.published || num(p.snapshot_count) > 0);
  if (!shown.length) {
    section.append(el('p', { class: 'empty-note' },
      'Not published yet. Snapshots appear here after the reel is published and the insights collector runs.'));
    return section;
  }
  const grid = el('div', { class: 'perf-grid' });
  for (const p of shown) grid.append(buildPlatformPerformance(p));
  section.append(grid);
  return section;
}

function buildPlatformPerformance(p) {
  const label = PLATFORM_LABELS[p.platform] || str(p.platform);
  const latest = isPlainObject(p.latest) ? p.latest : null;
  const card = el('article', { class: 'perf-card', attrs: { 'aria-label': `${label} performance` } });

  const head = el('div', { class: 'perf-head' },
    el('h3', { class: 'target-name' }, label),
    p.published
      ? el('span', { class: 'muted small-text' }, `published ${formatAge(p.age_hours)} ago`)
      : badge('Not published', 'muted'));
  const url = safeExternalUrl(p.url);
  if (url) {
    head.append(el('a', {
      class: 'view-post',
      attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' },
    }, 'View post ↗'));
  }
  card.append(head);

  if (!latest) {
    card.append(el('p', { class: 'empty-note small' }, p.collect_enabled
      ? 'No snapshots yet. Run “Collect now (due)” on the Insights page once a snapshot is due.'
      : 'No snapshots yet, and this platform is not in insights.enabled.'));
  } else {
    card.append(el('p', { class: 'perf-sub muted' },
      `Latest snapshot at ${formatAge(latest.age_hours)} · captured `,
      agoEl(latest.captured_at),
      ` · ${str(latest.source)}`));
    card.append(buildMetricGrid(METRIC_DEFS, latest.metrics, 'perf-metrics'));
    card.append(el('h4', { class: 'perf-subhead' }, 'Per-view rates'));
    const rates = buildMetricGrid(RATE_DEFS, latest.rates, 'perf-metrics perf-rates');
    if (latest.view_pct_source === 'derived') {
      rates.append(el('p', { class: 'perf-footnote muted' }, 'Avg % viewed is derived: avg watch seconds ÷ reel duration.'));
    }
    card.append(rates);
  }

  const series = Array.isArray(p.series) ? p.series.filter(isPlainObject) : [];
  if (series.length) {
    card.append(el('h4', { class: 'perf-subhead' }, 'Views over snapshots'));
    card.append(buildSparkline(series, label));
  }

  card.append(el('h4', { class: 'perf-subhead' }, 'Snapshot schedule'));
  card.append(buildSchedule(p));

  if (latest && Array.isArray(latest.notes) && latest.notes.length) {
    card.append(el('details', { class: 'perf-notes' },
      el('summary', {}, `Collector notes (${latest.notes.length})`),
      el('ul', {}, ...latest.notes.map((n) => el('li', {}, str(n))))));
  }

  card.append(buildComments(p.comments, label));
  return card;
}

function buildMetricGrid(defs, values, className) {
  const dl = el('dl', { class: className });
  for (const def of defs) {
    const cell = isPlainObject(values) && isPlainObject(values[def.key]) ? values[def.key] : null;
    const value = cell ? cell.value : null;
    const why = cell && str(cell.why) ? cell.why : (value === null ? 'Not available.' : '');
    dl.append(el('div', { class: `perf-metric${value === null ? ' is-missing' : ''}` },
      el('dt', {}, def.label),
      el('dd', { attrs: value === null ? { title: why, 'aria-label': `${def.label}: not available. ${why}` } : {} },
        formatValue(value, def.format))));
  }
  return dl;
}

/* Inline SVG sparkline: one series, 2px line, hoverable points with native tooltips. */
function buildSparkline(series, label) {
  const NS = 'http://www.w3.org/2000/svg';
  const width = 280;
  const height = 64;
  const pad = 8;
  const points = series.filter((s) => num(s.views) !== null && num(s.age_hours) !== null);
  const wrap = el('figure', { class: 'sparkline' });
  if (!points.length) {
    wrap.append(el('p', { class: 'empty-note small' }, 'No view counts in the snapshots yet.'));
    return wrap;
  }
  const xs = points.map((s) => s.age_hours);
  const ys = points.map((s) => s.views);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys, 1);
  const x = (v) => (maxX === minX ? width / 2 : pad + ((v - minX) / (maxX - minX)) * (width - pad * 2));
  const y = (v) => height - pad - (v / maxY) * (height - pad * 2);

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'sparkline-svg');
  svg.setAttribute('role', 'img');
  const summary = `${label} views: ${points.map((s) => `${formatValue(s.views, 'count')} at ${formatAge(s.age_hours)}`).join(', ')}`;
  svg.setAttribute('aria-label', summary);

  const baseline = document.createElementNS(NS, 'line');
  baseline.setAttribute('x1', String(pad));
  baseline.setAttribute('x2', String(width - pad));
  baseline.setAttribute('y1', String(height - pad));
  baseline.setAttribute('y2', String(height - pad));
  baseline.setAttribute('class', 'sparkline-base');
  svg.append(baseline);

  if (points.length > 1) {
    const path = document.createElementNS(NS, 'polyline');
    path.setAttribute('points', points.map((s) => `${x(s.age_hours).toFixed(1)},${y(s.views).toFixed(1)}`).join(' '));
    path.setAttribute('class', 'sparkline-line');
    svg.append(path);
  }
  points.forEach((s, index) => {
    const group = document.createElementNS(NS, 'g');
    group.setAttribute('class', 'sparkline-point');
    const hit = document.createElementNS(NS, 'circle');
    hit.setAttribute('cx', x(s.age_hours).toFixed(1));
    hit.setAttribute('cy', y(s.views).toFixed(1));
    hit.setAttribute('r', '9');
    hit.setAttribute('class', 'sparkline-hit');
    const dot = document.createElementNS(NS, 'circle');
    dot.setAttribute('cx', x(s.age_hours).toFixed(1));
    dot.setAttribute('cy', y(s.views).toFixed(1));
    dot.setAttribute('r', index === points.length - 1 ? '4' : '3');
    dot.setAttribute('class', 'sparkline-dot');
    const title = document.createElementNS(NS, 'title');
    title.textContent = `${formatValue(s.views, 'count')} views at ${formatAge(s.age_hours)} (${formatAbsolute(s.captured_at)})`;
    group.append(hit, dot, title);
    svg.append(group);
  });
  wrap.append(svg);
  const last = points[points.length - 1];
  wrap.append(el('figcaption', { class: 'sparkline-caption muted' },
    `${formatValue(points[0].views, 'count')} at ${formatAge(points[0].age_hours)} → `,
    el('strong', {}, formatValue(last.views, 'count')),
    ` at ${formatAge(last.age_hours)} · ${points.length} snapshot${points.length === 1 ? '' : 's'}`));
  return wrap;
}

function buildSchedule(p) {
  const list = el('ul', { class: 'schedule-list' });
  const schedule = Array.isArray(p.schedule) ? p.schedule.filter(isPlainObject) : [];
  for (const item of schedule) {
    const age = formatAge(item.age_hours);
    let text;
    let tone;
    if (item.state === 'captured') {
      text = `${age} captured`;
      tone = 'passed';
    } else if (item.state === 'owed') {
      text = `${age} due now`;
      tone = 'waiting';
    } else {
      text = p.published && item.due_at ? `${age} due ${formatLocal(item.due_at)}` : `${age} after publish`;
      tone = 'muted';
    }
    list.append(el('li', {}, badge(text, tone)));
  }
  const extra = (Array.isArray(p.captured_ages) ? p.captured_ages : [])
    .filter((a) => num(a) !== null).map(formatAge);
  const block = el('div', { class: 'schedule-block' }, list);
  if (extra.length) {
    block.append(el('p', { class: 'perf-footnote muted' }, `Snapshots captured at: ${extra.join(', ')}`));
  }
  if (!p.collect_enabled) {
    block.append(el('p', { class: 'perf-footnote muted' }, 'This platform is not in insights.enabled, so collect skips it.'));
  }
  return block;
}

function buildComments(comments, label) {
  const total = isPlainObject(comments) ? num(comments.total) ?? 0 : 0;
  const shown = isPlainObject(comments) && Array.isArray(comments.shown) ? comments.shown.filter(isPlainObject) : [];
  const details = el('details', { class: 'comments-block', open: total > 0 && total <= 5 },
    el('summary', {}, `Comments (${total})`));
  if (!shown.length) {
    details.append(el('p', { class: 'empty-note small' }, `No ${label} comments collected yet.`));
    return details;
  }
  const list = el('ol', { class: 'comment-list' });
  for (const c of shown) {
    // Untrusted text: always rendered with textContent through el(), never as HTML.
    list.append(el('li', { class: 'comment' },
      el('p', { class: 'comment-text' }, str(c.text)),
      el('p', { class: 'comment-meta muted' },
        str(c.author) ? `@${str(c.author)} · ` : '',
        c.published_at ? formatLocal(c.published_at) : 'no date',
        num(c.like_count) ? ` · ${c.like_count} like${c.like_count === 1 ? '' : 's'}` : '')));
  }
  details.append(list);
  if (total > shown.length) {
    details.append(el('p', { class: 'perf-footnote muted' }, `Showing the newest ${shown.length} of ${total}.`));
  }
  return details;
}

/* Reel detail: Your feedback. */
function parseTags(text) {
  return String(text || '')
    .split(',')
    .map((t) => t.trim().toLowerCase().replace(/\s+/g, '-'))
    .filter(Boolean);
}

function buildFeedback(detail) {
  const entries = Array.isArray(detail.feedback) ? detail.feedback.filter(isPlainObject) : [];
  const draft = state.feedbackDraft;
  const section = el('section', {
    class: 'panel feedback-panel',
    attrs: { 'aria-labelledby': 'feedback-heading' },
  }, sectionHead('Insights', 'Your feedback', 'feedback-heading',
    entries.length ? `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}` : ''));

  const stars = el('div', { class: 'star-row', attrs: { role: 'radiogroup', 'aria-label': 'Rating, 1 to 5 stars' } });
  for (let value = 1; value <= 5; value += 1) {
    const on = draft.rating >= value;
    stars.append(el('button', {
      class: `star${on ? ' is-on' : ''}`,
      attrs: {
        type: 'button',
        id: `feedback-star-${value}`,
        role: 'radio',
        'aria-checked': String(draft.rating === value),
        'aria-label': `${value} star${value === 1 ? '' : 's'}`,
        title: `${value} / 5`,
      },
      disabled: state.feedbackBusy,
      on: {
        click: () => {
          state.feedbackDraft.rating = value;
          renderDetailNow();
        },
      },
    }, on ? '★' : '☆'));
  }

  const text = el('textarea', {
    class: 'note-input feedback-text',
    attrs: { id: 'feedback-text', rows: '3', maxlength: '4000', placeholder: 'What worked, what did not?' },
    value: draft.text,
    disabled: state.feedbackBusy,
    on: { input: (event) => { state.feedbackDraft.text = event.target.value; } },
  });

  const tagsInput = el('input', {
    class: 'note-input feedback-tags',
    attrs: { id: 'feedback-tags', type: 'text', placeholder: 'tags, comma separated (e.g. hook, pacing)' },
    value: draft.tags,
    disabled: state.feedbackBusy,
    on: {
      input: (event) => {
        state.feedbackDraft.tags = event.target.value;
        const chips = dom.main.querySelector('.feedback-draft-chips');
        if (chips) chips.replaceChildren(...parseTags(event.target.value).map((t) => el('span', { class: 'tag-chip' }, t)));
      },
    },
  });

  const submit = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'submit' },
    disabled: state.feedbackBusy || draft.rating < 1,
  }, state.feedbackBusy ? 'Saving…' : 'Save feedback');

  const form = el('form', {
    class: 'feedback-form',
    on: {
      submit: (event) => {
        event.preventDefault();
        submitFeedback();
      },
    },
  },
  el('p', { class: 'field-label' }, 'Rating'),
  stars,
  el('label', { class: 'field-label', attrs: { for: 'feedback-text' } }, 'Notes'),
  text,
  el('label', { class: 'field-label', attrs: { for: 'feedback-tags' } }, 'Tags'),
  tagsInput,
  el('div', { class: 'feedback-chips feedback-draft-chips' }, ...parseTags(draft.tags).map((t) => el('span', { class: 'tag-chip' }, t))),
  el('div', { class: 'feedback-actions' }, submit,
    state.feedbackMessage
      ? el('span', {
        class: `feedback-msg${state.feedbackMessage.ok ? '' : ' is-error'}`,
        attrs: { role: state.feedbackMessage.ok ? 'status' : 'alert' },
      }, state.feedbackMessage.text)
      : null));
  section.append(form);

  if (!entries.length) {
    section.append(el('p', { class: 'empty-note small' }, 'No feedback recorded for this reel yet.'));
    return section;
  }
  const list = el('ol', { class: 'feedback-list' });
  for (const f of entries) {
    const rating = Math.max(0, Math.min(5, num(f.rating) ?? 0));
    list.append(el('li', { class: 'feedback-item' },
      el('div', { class: 'feedback-item-head' },
        el('span', { class: 'feedback-stars', attrs: { 'aria-label': `${rating} of 5 stars` } },
          '★'.repeat(rating) + '☆'.repeat(5 - rating)),
        badge(str(f.source) || 'unknown', str(f.source) === 'portal' ? 'running' : 'muted'),
        el('span', { class: 'muted small-text', attrs: { title: formatAbsolute(f.ts) } }, formatLocal(f.ts))),
      str(f.text) ? el('p', { class: 'feedback-item-text' }, str(f.text)) : null,
      Array.isArray(f.tags) && f.tags.length
        ? el('div', { class: 'feedback-chips' }, ...f.tags.map((t) => el('span', { class: 'tag-chip' }, str(t))))
        : null));
  }
  section.append(list);
  return section;
}

async function submitFeedback() {
  if (!requireToken()) return;
  if (state.feedbackBusy || !state.reelId) return;
  const draft = state.feedbackDraft;
  if (draft.rating < 1 || draft.rating > 5) {
    state.feedbackMessage = { ok: false, text: 'Pick a rating from 1 to 5 stars.' };
    renderDetailNow();
    return;
  }
  const id = state.reelId;
  state.feedbackBusy = true;
  state.feedbackMessage = null;
  renderDetailNow();
  try {
    await postJson(`/api/reels/${encodeURIComponent(id)}/feedback`, {
      rating: draft.rating,
      text: draft.text.trim(),
      tags: parseTags(draft.tags),
    });
    state.feedbackDraft = { rating: 0, text: '', tags: '' };
    state.feedbackMessage = { ok: true, text: 'Feedback saved.' };
    announce('Feedback saved');
  } catch (error) {
    handleActionError(error);
    state.feedbackMessage = { ok: false, text: messageFor(error) };
  } finally {
    state.feedbackBusy = false;
    renderDetailNow();
    await refreshCurrent({ silent: true });
  }
}

/* Account-level Insights page. */
async function loadInsights(seq, signal) {
  const data = await getJson(`/api/insights?by=${encodeURIComponent(state.insightsFeature)}`, { signal });
  if (seq !== state.requestSeq || state.view !== 'insights') return;
  if (!isPlainObject(data)) throw new Error('Unexpected insights response.');
  const { generated_at: _ignored, report, ...rest } = data;
  const stableReport = isPlainObject(report) ? { ...report, generated_at: '' } : report;
  const fingerprint = JSON.stringify([rest, stableReport]);
  state.insights = data;
  if (fingerprint !== state.insightsFingerprint || !dom.main.querySelector('.view-insights')) {
    state.insightsFingerprint = fingerprint;
    renderInsightsPreservingScroll();
  }
}

function renderInsightsPreservingScroll() {
  const scrollY = window.scrollY;
  renderInsightsView();
  window.scrollTo({ top: scrollY, behavior: 'auto' });
}

function renderInsightsView() {
  const data = state.insights;
  if (!data) return;
  const view = el('div', { class: 'view view-insights' },
    el('header', { class: 'detail-hero' },
      el('p', { class: 'eyebrow' }, 'Account'),
      el('h1', { class: 'detail-title' }, 'Insights'),
      buildInsightsMeta(data)),
    el('div', { class: 'detail-grid' },
      el('div', { class: 'detail-main' },
        buildReportPanel(data),
        buildByFeaturePanel(data),
        buildCommentsPanel(data),
        buildLearningsPanel(data),
        buildNoisePanel(data)),
      el('div', { class: 'detail-side' },
        buildPostingPlanPanel(data),
        buildTopicRequestsPanel(data),
        buildInsightsActions(data),
        buildRunsPanel(data))));
  dom.main.replaceChildren(view);
}

function buildInsightsMeta(data) {
  const cfg = isPlainObject(data.config) ? data.config : {};
  const enabled = Array.isArray(cfg.enabled) && cfg.enabled.length
    ? cfg.enabled.map((p) => PLATFORM_LABELS[p] || p).join(', ')
    : 'none';
  const meta = el('div', { class: 'detail-meta' },
    el('span', { class: 'meta-chip' }, `collect: ${enabled}`),
    el('span', { class: 'meta-chip' }, `matched age ${formatAge(cfg.report_age_hours)}`),
    el('span', { class: 'meta-chip' }, `rolling window ${num(cfg.rolling_window) ?? '—'}`),
    el('span', { class: 'meta-chip' }, `snapshots at ${(Array.isArray(cfg.snapshot_ages_hours) ? cfg.snapshot_ages_hours : []).map(formatAge).join(', ') || '—'}`));
  const wrap = el('div', {}, meta);
  if (str(cfg.error)) {
    wrap.append(el('p', { class: 'release-mode' }, `Insights config problem (defaults used): ${cfg.error}`));
  }
  return wrap;
}

function buildReportPanel(data) {
  const report = isPlainObject(data.report) ? data.report : null;
  const rows = report && Array.isArray(report.rows) ? report.rows.filter(isPlainObject) : [];
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'report-heading' } },
    sectionHead('Deterministic', 'Account report', 'report-heading',
      report ? `${num(report.n_with_data) ?? 0} of ${num(report.n_reels) ?? 0} reels with data` : ''));
  if (str(data.report_error)) {
    section.append(el('p', { class: 'target-error' }, `Report failed: ${data.report_error}`));
    return section;
  }
  if (!rows.length) {
    section.append(el('p', { class: 'empty-note' },
      'No snapshots yet. The report fills in after reels are published and “Collect now (due)” has run.'));
    return section;
  }
  section.append(el('p', { class: 'perf-footnote muted' },
    `Rates at the matched age (${formatAge(report.report_age_hours)}), ranked #k/n against the rolling median of the last ${num(report.rolling_window) ?? '—'} matched reels per platform.`));
  const table = el('table', { class: 'report-table' });
  const head = ['Reel', 'Platform', 'Age', 'Views', ...RATE_DEFS.map((d) => d.label), 'vs median'];
  table.append(el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { attrs: { scope: 'col' } }, h)))));
  const body = el('tbody');
  for (const r of rows) {
    const cells = [
      el('td', {}, reelLink(r.reel_id, str(r.title) || str(r.reel_id))),
      el('td', {}, PLATFORM_LABELS[r.platform] || str(r.platform)),
      el('td', {}, formatAge(r.age_hours), r.matched ? null : el('span', { class: 'immature' }, ' immature')),
      el('td', { class: 'num' }, formatValue(r.views, 'count')),
    ];
    for (const def of RATE_DEFS) {
      const rank = isPlainObject(r.rates) && isPlainObject(r.rates[def.key]) ? r.rates[def.key] : {};
      let text = formatValue(rank.value, def.format);
      if (def.key === 'view_pct' && r.view_pct_source === 'derived' && num(rank.value) !== null) text += '*';
      const parts = [text];
      if (num(rank.rank) !== null) parts.push(el('span', { class: 'rank muted' }, ` #${rank.rank}/${rank.n}`));
      if (num(rank.lift_pct) !== null) parts.push(el('span', { class: 'lift' }, ` (${rank.lift_pct >= 0 ? '+' : ''}${rank.lift_pct}%)`));
      const tip = num(rank.median) !== null ? `median ${formatValue(rank.median, def.format)} (n=${rank.n})` : '';
      cells.push(el('td', {
        class: `num${rank.vs_median ? ` vs-${rank.vs_median}` : ''}`,
        attrs: tip ? { title: tip } : {},
      }, ...parts));
    }
    const above = isPlainObject(r.above_median) ? r.above_median : {};
    cells.push(el('td', {}, num(above.compared) ? `${above.above}/${above.compared} above` : '—'));
    body.append(el('tr', {}, ...cells));
  }
  table.append(body);
  section.append(el('div', { class: 'table-scroll' }, table));

  const notes = Array.isArray(report.notes) ? report.notes.map(str).filter(Boolean) : [];
  const minN = num(report.min_n_for_lift);
  const small = ['instagram', 'youtube'].some((p) => {
    const n = num(report.baseline?.[p]?.n);
    return n !== null && n > 0 && minN !== null && n < minN;
  });
  if (small) {
    notes.unshift(`Small sample: fewer than ${minN} matched reels per platform, so ranks are hunches and no lift % is shown.`);
  }
  if (notes.length) {
    section.append(el('ul', { class: 'report-notes' }, ...notes.map((n) => el('li', {}, n))));
  }
  return section;
}

const FEATURE_METRIC_DEFS = [
  { key: 'views', label: 'Views', format: 'count' },
  { key: 'likes_per_view', label: 'Likes / view', format: 'ratio' },
  { key: 'comments_per_view', label: 'Comments / view', format: 'ratio' },
  { key: 'shares_per_view', label: 'Shares / view', format: 'ratio' },
  { key: 'saves_per_view', label: 'Saves / view', format: 'ratio' },
  { key: 'view_pct', label: 'Avg % viewed', format: 'percent100' },
];

/** "By feature": pick a packaging or content feature, see its buckets with n and median rates. */
function buildByFeaturePanel(data) {
  const by = isPlainObject(data.by_feature) ? data.by_feature : {};
  const features = Array.isArray(by.features) ? by.features.filter(isPlainObject) : [];
  const report = isPlainObject(by.report) ? by.report : null;
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'feature-heading' } },
    sectionHead('Packaging vs content', 'By feature', 'feature-heading',
      report ? `${str(report.kind)} · ${str(report.timezone)}` : ''));
  const select = el('select', {
    class: 'feature-select',
    attrs: { id: 'feature-select', 'aria-label': 'Feature to group by' },
    on: {
      change: (event) => {
        state.insightsFeature = str(event.target.value) || 'time_bucket';
        state.insightsFingerprint = '';
        refreshCurrent({ silent: true });
      },
    },
  });
  for (const kind of ['packaging', 'content']) {
    const group = el('optgroup', { attrs: { label: kind === 'packaging' ? 'Packaging' : 'Content' } });
    for (const f of features.filter((x) => x.kind === kind)) {
      const option = el('option', { attrs: { value: str(f.name) } }, str(f.name).replace(/_/g, ' '));
      if (f.name === by.feature) option.selected = true;
      group.append(option);
    }
    select.append(group);
  }
  section.append(el('div', { class: 'feature-picker' },
    el('label', { attrs: { for: 'feature-select' } }, 'Group by'), select,
    report ? el('span', { class: 'muted small-text' }, str(report.description)) : null));
  if (str(by.error)) {
    section.append(el('p', { class: 'target-error' }, `Feature report failed: ${by.error}`));
    return section;
  }
  const platforms = report && Array.isArray(report.platforms) ? report.platforms.filter(isPlainObject) : [];
  if (!platforms.length) {
    section.append(el('p', { class: 'empty-note' }, 'No matched reels yet. Buckets fill in once reels reach the matched age.'));
  }
  for (const p of platforms) {
    const table = el('table', { class: 'report-table feature-table' });
    table.append(el('thead', {}, el('tr', {},
      el('th', { attrs: { scope: 'col' } }, 'Bucket'),
      el('th', { attrs: { scope: 'col' } }, 'n'),
      ...FEATURE_METRIC_DEFS.map((d) => el('th', { attrs: { scope: 'col' } }, d.label)))));
    const body = el('tbody');
    const overall = isPlainObject(p.overall) ? p.overall : {};
    body.append(el('tr', { class: 'feature-overall' },
      el('td', {}, 'Overall'), el('td', { class: 'num' }, String(num(p.n_matched) ?? 0)),
      ...FEATURE_METRIC_DEFS.map((d) => el('td', { class: 'num' }, formatValue(overall[d.key], d.format)))));
    for (const b of (Array.isArray(p.buckets) ? p.buckets.filter(isPlainObject) : [])) {
      const med = isPlainObject(b.medians) ? b.medians : {};
      const vs = isPlainObject(b.vs_overall) ? b.vs_overall : {};
      const lift = isPlainObject(b.lift_pct) ? b.lift_pct : {};
      const reels = Array.isArray(b.reel_ids) ? b.reel_ids.map(str).filter(Boolean) : [];
      body.append(el('tr', { class: b.too_few ? 'too-few' : '' },
        el('td', { attrs: { title: reels.join(', ') } }, str(b.bucket)),
        el('td', { class: 'num' }, String(num(b.n) ?? 0), b.too_few ? el('span', { class: 'immature' }, ' too few') : null),
        ...FEATURE_METRIC_DEFS.map((d) => {
          const parts = [formatValue(med[d.key], d.format)];
          if (num(lift[d.key]) !== null) parts.push(el('span', { class: 'lift' }, ` (${lift[d.key] >= 0 ? '+' : ''}${lift[d.key]}%)`));
          return el('td', { class: `num${vs[d.key] ? ` vs-${vs[d.key]}` : ''}` }, ...parts);
        })));
    }
    table.append(body);
    section.append(el('h3', { class: 'subhead' }, `${PLATFORM_LABELS[p.platform] || str(p.platform)} · ${num(p.n_matched) ?? 0} matched reels`));
    section.append(el('div', { class: 'table-scroll' }, table));
  }
  const notes = report && Array.isArray(report.notes) ? report.notes.map(str).filter(Boolean) : [];
  if (notes.length) section.append(el('ul', { class: 'report-notes' }, ...notes.map((n) => el('li', {}, n))));
  return section;
}

const CLUSTER_KIND_LABELS = {
  question: 'Questions', confusion: 'Confusions', praise: 'Praise', correction: 'Corrections', topic_request: 'Topic requests',
};
const CLUSTER_KIND_TONES = { question: 'running', confusion: 'failed', praise: 'passed', correction: 'waiting', topic_request: 'muted' };

/** Comment clusters per reel from the latest analysis (paraphrases; raw comments stay on the reel page). */
function buildCommentsPanel(data) {
  const file = isPlainObject(data.learnings) ? data.learnings : {};
  const clusters = Array.isArray(file.comment_clusters) ? file.comment_clusters.filter(isPlainObject) : [];
  const confusions = Array.isArray(file.confusions) ? file.confusions.filter(isPlainObject) : [];
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'comments-heading' } },
    sectionHead('Latest analysis', 'What viewers said', 'comments-heading',
      clusters.length ? `${clusters.length} cluster(s)` : ''));
  if (!clusters.length && !confusions.length) {
    section.append(el('p', { class: 'empty-note' }, 'No comment clusters yet. Collect comments, then run the analysis.'));
    return section;
  }
  const byReel = new Map();
  for (const c of clusters) {
    const id = str(c.reel_id);
    if (!byReel.has(id)) byReel.set(id, []);
    byReel.get(id).push(c);
  }
  for (const [reelId, items] of byReel) {
    const list = el('ul', { class: 'plain-list cluster-list' });
    for (const c of items) {
      const ids = Array.isArray(c.comment_ids) ? c.comment_ids.length : 0;
      list.append(el('li', {},
        badge(CLUSTER_KIND_LABELS[c.kind] || str(c.kind), CLUSTER_KIND_TONES[c.kind] || 'muted'),
        ' ', str(c.summary), el('span', { class: 'muted small-text' }, ` (${ids} comment${ids === 1 ? '' : 's'})`)));
    }
    section.append(el('div', { class: 'cluster-reel' }, el('h3', { class: 'subhead' }, reelLink(reelId)), list));
  }
  if (confusions.length) {
    section.append(el('h3', { class: 'subhead' }, 'Confusions to fix in the next scripts'));
    section.append(el('ul', { class: 'plain-list' }, ...confusions.map((c) => el('li', {},
      reelLink(str(c.reel_id)), ': ', el('strong', {}, str(c.point)), ` — fix: ${str(c.suggested_fix)}`))));
  }
  return section;
}

function buildTopicRequestsPanel(data) {
  const file = isPlainObject(data.learnings) ? data.learnings : {};
  const topics = Array.isArray(file.topic_requests) ? file.topic_requests.filter(isPlainObject) : [];
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'topics-heading' } },
    sectionHead('From comments', 'Topic requests', 'topics-heading', topics.length ? String(topics.length) : ''));
  if (!topics.length) {
    section.append(el('p', { class: 'empty-note small' }, 'No topic requests yet.'));
    return section;
  }
  section.append(el('ol', { class: 'plain-list' }, ...topics.map((t) => {
    const evidence = Array.isArray(t.evidence) ? t.evidence.filter(isPlainObject) : [];
    const reels = [...new Set(evidence.map((e) => str(e.reel_id)).filter(Boolean))];
    return el('li', {},
      el('strong', {}, str(t.topic)),
      el('span', { class: 'muted small-text' }, ` ${evidence.length} comment(s) on ${reels.length} reel(s) · last ${str(t.last_seen) || '—'}`),
      str(t.note) ? el('p', { class: 'small-text' }, str(t.note)) : null);
  })));
  section.append(el('p', { class: 'perf-footnote muted' }, 'Also written to insights/topic-requests.md for the concept stage (soft guidance).'));
  return section;
}

function buildPostingPlanPanel(data) {
  const file = isPlainObject(data.learnings) ? data.learnings : {};
  const plan = isPlainObject(file.posting_plan) ? file.posting_plan : null;
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'plan-heading' } },
    sectionHead('Suggestion', 'Posting plan', 'plan-heading', plan ? `vary ${str(plan.variable).replace(/_/g, ' ')}` : ''));
  if (!plan) {
    section.append(el('p', { class: 'empty-note small' }, 'No posting plan yet. The analysis suggests one packaging variable to vary across the next reels.'));
    return section;
  }
  const hold = Array.isArray(plan.hold_constant) ? plan.hold_constant.map(str).filter(Boolean) : [];
  section.append(el('p', {}, el('strong', {}, 'Vary: '), str(plan.variable).replace(/_/g, ' ')));
  section.append(el('p', {}, el('strong', {}, 'Keep the same: '), hold.length ? hold.join(', ').replace(/_/g, ' ') : 'everything else'));
  if (str(plan.rationale)) section.append(el('p', { class: 'muted' }, str(plan.rationale)));
  const slots = Array.isArray(plan.slots) ? plan.slots.filter(isPlainObject) : [];
  section.append(el('ol', { class: 'plain-list' }, ...slots.map((s) => el('li', {},
    el('strong', {}, str(s.value)),
    str(s.at) ? ` — ${formatAbsolute(s.at)}` : '',
    str(s.note) ? el('span', { class: 'muted small-text' }, ` ${str(s.note)}`) : null))));
  section.append(el('p', { class: 'perf-footnote muted' }, 'Schedule each approved reel with the Schedule field on its Publish panel.'));
  return section;
}

function buildLearningsPanel(data) {
  const file = isPlainObject(data.learnings) ? data.learnings : null;
  const all = file && Array.isArray(file.learnings) ? file.learnings.filter(isPlainObject) : [];
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'learnings-heading' } },
    sectionHead('Soft guidance', 'Learnings', 'learnings-heading',
      file && str(file.generated_at) ? `updated ${formatLocal(file.generated_at)}` : ''));
  if (str(data.learnings_error)) {
    section.append(el('p', { class: 'target-error' }, `learnings.json: ${data.learnings_error}`));
    return section;
  }
  if (file && (str(file.summary) || str(file.sample_note))) {
    section.append(el('div', { class: 'learn-summary' },
      str(file.summary) ? el('p', {}, file.summary) : null,
      str(file.sample_note) ? el('p', { class: 'muted' }, file.sample_note) : null));
  }
  if (!all.length) {
    section.append(el('p', { class: 'empty-note' }, 'No learnings yet. Run analysis once reels have data or feedback.'));
    return section;
  }
  for (const status of LEARNING_STATUS_ORDER) {
    const items = all.filter((l) => l.status === status);
    if (!items.length) continue;
    const group = el('details', { class: 'learn-group', open: status !== 'retired' },
      el('summary', {}, `${statusLabel(status)} (${items.length})`));
    const list = el('ul', { class: 'learn-list' });
    for (const l of items) {
      const evidence = Array.isArray(l.evidence) ? l.evidence.filter(isPlainObject) : [];
      list.append(el('li', { class: `learn-item learn-${status}` },
        el('div', { class: 'learn-head' },
          el('span', { class: `learn-kind kind-${str(l.kind)}` }, str(l.kind).toUpperCase() || '?'),
          el('p', { class: 'learn-statement' }, str(l.statement))),
        el('div', { class: 'learn-meta' },
          badge(str(l.source) || 'unknown', SOURCE_TONES[l.source] || 'muted'),
          el('span', { class: 'meta-chip' }, `confidence: ${str(l.confidence) || '—'}`),
          el('span', { class: 'muted small-text' }, `seen ${str(l.first_seen) || '—'} · confirmed ${str(l.last_confirmed) || '—'}`),
          el('span', { class: 'muted small-text mono' }, str(l.id))),
        evidence.length
          ? el('ul', { class: 'learn-evidence' }, ...evidence.map((e) => el('li', {},
            reelLink(str(e.reel_id)), str(e.why) ? ` — ${str(e.why)}` : '')))
          : null));
    }
    group.append(list);
    section.append(group);
  }
  return section;
}

function buildNoisePanel(data) {
  const file = isPlainObject(data.learnings) ? data.learnings : {};
  const noise = Array.isArray(file.noise) ? file.noise.filter(isPlainObject) : [];
  const tests = Array.isArray(file.next_tests) ? file.next_tests.filter(isPlainObject) : [];
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'noise-heading' } },
    sectionHead('Latest analysis', 'Noise and next tests', 'noise-heading', ''));
  section.append(el('h3', { class: 'subhead' }, 'Noise / unknown'));
  section.append(noise.length
    ? el('ul', { class: 'plain-list' }, ...noise.map((n) => el('li', {},
      el('strong', {}, str(n.statement)), str(n.why) ? ` — ${str(n.why)}` : '')))
    : el('p', { class: 'empty-note small' }, 'Nothing flagged as noise.'));
  section.append(el('h3', { class: 'subhead' }, 'Next tests'));
  section.append(tests.length
    ? el('ul', { class: 'plain-list' }, ...tests.map((t) => el('li', {},
      el('strong', {}, str(t.change)),
      str(t.variable) ? ` (variable: ${str(t.variable)})` : '',
      str(t.hypothesis) ? ` — ${str(t.hypothesis)}` : '')))
    : el('p', { class: 'empty-note small' }, 'No tests proposed yet.'));
  return section;
}

function buildInsightsActions(data) {
  const available = data.cli_available !== false;
  const busy = state.insightsBusy;
  const section = el('section', { class: 'panel publish-panel', attrs: { 'aria-labelledby': 'insights-actions-heading' } },
    sectionHead('Run', 'Collect and analyze', 'insights-actions-heading', available ? '' : 'CLI missing'));
  const buttons = el('div', { class: 'publish-actions' },
    el('button', {
      class: 'btn publish-btn',
      attrs: { type: 'button', title: 'Runs: insights collect --due' },
      disabled: Boolean(busy) || !available,
      on: { click: () => runInsightsAction('collect') },
    }, 'Collect now (due)'),
    el('button', {
      class: 'btn btn-primary publish-btn',
      attrs: { type: 'button', title: 'Runs: insights analyze' },
      disabled: Boolean(busy) || !available,
      on: { click: () => runInsightsAction('analyze') },
    }, 'Run analysis'));
  section.append(buttons);
  section.append(el('p', { class: 'perf-footnote muted' },
    'Collect reads metrics and comments for snapshots that are due (read-only platform calls). Analysis asks the configured analyst to update the learnings.'));
  if (busy) {
    section.append(el('div', { class: 'busy-row', attrs: { role: 'status' } },
      el('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } }),
      el('span', {}, busy === 'collect' ? 'Collecting…' : 'Analyzing…'),
      el('span', { class: 'publish-elapsed mono' }, `${elapsedText()} elapsed`)));
  }
  if (state.lastRun && str(state.lastRun.promptPath)) {
    section.append(el('div', { class: 'release-mode', attrs: { role: 'note' } },
      el('p', {}, 'Manual analyst: give this prompt to your agent, then run analyze --ingest latest.'),
      el('p', { class: 'mono' }, state.lastRun.promptPath)));
  }
  section.append(buildRunConsole('No runs yet. Collect or analyze to see the CLI output.'));
  return section;
}

function buildRunsPanel(data) {
  const runs = Array.isArray(data.runs) ? data.runs.filter(isPlainObject) : [];
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'runs-heading' } },
    sectionHead('Audit', 'Recent runs', 'runs-heading', runs.length ? String(runs.length) : ''));
  if (!runs.length) {
    section.append(el('p', { class: 'empty-note small' }, 'No collect or analyze runs recorded.'));
    return section;
  }
  const list = el('ol', { class: 'runs-list' });
  for (const r of runs) {
    const result = str(r.result);
    const tone = result === 'ok' ? 'passed' : result === 'prepared' || result === 'partial' ? 'waiting' : 'failed';
    const details = [];
    if (r.action === 'collect') {
      if (r.dry_run === true) details.push('dry run');
      if (r.due_only === true) details.push('due only');
      if (num(r.collected) !== null) details.push(`${r.collected} collected`);
      if (num(r.skipped) !== null) details.push(`${r.skipped} skipped`);
      if (Array.isArray(r.failed) && r.failed.length) details.push(`${r.failed.length} failed`);
    } else {
      for (const k of ['active', 'proposed', 'retired']) if (num(r[k]) !== null) details.push(`${r[k]} ${k}`);
      if (str(r.launcher)) details.push(`launcher ${str(r.launcher)}`);
      if (str(r.reason)) details.push(str(r.reason));
    }
    list.append(el('li', { class: 'run-item' },
      badge(result || 'unknown', tone),
      el('span', { class: 'run-action' }, str(r.action)),
      el('span', { class: 'muted small-text', attrs: { title: formatAbsolute(r.ts) } }, formatLocal(r.ts)),
      details.length ? el('span', { class: 'muted small-text' }, details.join(' · ')) : null));
  }
  section.append(list);
  return section;
}

async function runInsightsAction(action) {
  if (!requireToken()) return;
  if (state.insightsBusy) return;
  const text = action === 'collect'
    ? 'Collect owed snapshots now?\n\nThis calls the platforms (read-only) for every reel that owes a snapshot.'
    : 'Run the performance analysis now?\n\nThis launches the configured analyst and may update the learnings.';
  if (!window.confirm(text)) return;
  const label = action === 'collect' ? 'insights collect --due' : 'insights analyze';
  state.insightsBusy = action;
  state.publishStartedAt = Date.now();
  state.lastRun = null;
  startElapsedTimer(() => Boolean(state.insightsBusy));
  renderInsightsPreservingScroll();
  try {
    const result = await postJson(`/api/insights/${action}`, { confirm: true });
    state.lastRun = { ...toRun(label, result), promptPath: str(result?.promptPath) };
    announce(result?.ok === false ? `${label} failed` : `${label} finished`);
  } catch (error) {
    handleActionError(error);
    state.lastRun = errorRun(label, error);
  } finally {
    state.insightsBusy = null;
    state.publishStartedAt = 0;
    stopElapsedTimer();
    renderInsightsPreservingScroll();
    await refreshCurrent({ silent: true });
  }
}

function renderInsightsError(error) {
  const retry = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'button' },
    on: { click: () => refreshCurrent({ silent: false }) },
  }, 'Try again');
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('div', { class: 'empty-state' },
      el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
      el('h1', { class: 'empty-title' }, "Can't load insights"),
      el('p', { class: 'empty-copy' }, messageFor(error)),
      retry)));
}

/* Account-level Models page: stage x model scoreboard. */
const MODEL_COLUMNS = [
  { key: 'model', label: 'Model', type: 'text', value: (r) => r.model },
  { key: 'composite', label: 'Composite', type: 'num', value: (r) => r.composite },
  { key: 'attempts', label: 'n', type: 'num', value: (r) => r.attempts },
  { key: 'pass', label: 'Pass', type: 'num', value: (r) => r.pass_rate },
  { key: 'first_pass', label: '1st pass', type: 'num', value: (r) => r.first_pass_rate },
  { key: 'score', label: 'Score', type: 'num', value: (r) => r.mean_reviewer_score },
  { key: 'rework', label: 'Rework', type: 'num', value: (r) => r.mean_rework_rounds },
  { key: 'errors', label: 'Errors (q/no/inv)', type: 'num', value: (r) => errorTotal(r) },
  { key: 'median', label: 'Median', type: 'num', value: (r) => r.median_wall_sec },
  { key: 'p90', label: 'p90', type: 'num', value: (r) => r.p90_wall_sec },
  { key: 'tokens', label: 'Tokens in/out', type: 'text', value: (r) => tokenPair(r) },
  { key: 'cost', label: 'Cost/attempt', type: 'num', value: (r) => r.avg_cost_usd },
  { key: 'cost_pass', label: 'Cost/pass', type: 'num', value: (r) => r.cost_per_pass_usd },
  { key: 'trust', label: 'Trust', type: 'text', value: (r) => (r.trusted ? 'yes' : 'too few') },
];

function errorTotal(row) {
  const errors = isPlainObject(row?.error_counts_by_kind) ? row.error_counts_by_kind : {};
  return (num(errors.quota) ?? 0) + (num(errors['no-output']) ?? 0) + (num(errors.invalid) ?? 0);
}

function tokenPair(row) {
  const a = num(row?.avg_tokens_in);
  const b = num(row?.avg_tokens_out);
  if (a === null && b === null) return 'n/a';
  return `${a === null ? '?' : Math.round(a)} / ${b === null ? '?' : Math.round(b)}`;
}

function formatPercent(value) {
  const n = num(value);
  return n === null ? 'n/a' : `${Math.round(n * 100)}%`;
}

function formatSecondsCell(value) {
  const n = num(value);
  return n === null ? 'n/a' : n < 90 ? `${Math.round(n)}s` : formatDuration(n);
}

function formatUsdCell(value) {
  const n = num(value);
  if (n === null) return 'n/a';
  if (n === 0) return 'free';
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

function sortModelRows(rows) {
  const { key, dir } = state.modelsSort;
  const column = MODEL_COLUMNS.find((c) => c.key === key) ?? MODEL_COLUMNS[1];
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = column.value(a);
    const bv = column.value(b);
    if (column.type === 'text') return sign * String(av ?? '').localeCompare(String(bv ?? ''));
    const an = num(av);
    const bn = num(bv);
    if (an === null && bn === null) return String(a.model).localeCompare(String(b.model));
    if (an === null) return 1;
    if (bn === null) return -1;
    if (an !== bn) return sign * (an - bn);
    return String(a.model).localeCompare(String(b.model));
  });
}

function setModelSort(key) {
  const column = MODEL_COLUMNS.find((c) => c.key === key);
  if (!column) return;
  if (state.modelsSort.key === key) {
    state.modelsSort.dir = state.modelsSort.dir === 'asc' ? 'desc' : 'asc';
  } else {
    state.modelsSort.key = key;
    state.modelsSort.dir = column.type === 'text' ? 'asc' : 'desc';
  }
  renderModelsPreservingScroll();
}

async function loadModels(seq, signal) {
  const data = await getJson('/api/models', { signal });
  if (seq !== state.requestSeq || state.view !== 'models') return;
  if (!isPlainObject(data)) throw new Error('Unexpected models response.');
  const { generated_at: _ignored, ...rest } = data;
  const fingerprint = JSON.stringify(rest);
  state.models = data;
  if (fingerprint !== state.modelsFingerprint || !dom.main.querySelector('.view-models')) {
    state.modelsFingerprint = fingerprint;
    renderModelsPreservingScroll();
  }
}

function renderModelsPreservingScroll() {
  const scrollY = window.scrollY;
  renderModelsView();
  window.scrollTo({ top: scrollY, behavior: 'auto' });
}

function renderModelsView() {
  const data = state.models;
  if (!data) return;
  const stages = Array.isArray(data.stages) ? data.stages.filter(isPlainObject) : [];
  const personas = isPlainObject(data.personas) ? data.personas : {};
  const totals = isPlainObject(data.totals) ? data.totals : {};
  const view = el('div', { class: 'view view-models' },
    el('header', { class: 'detail-hero' },
      el('p', { class: 'eyebrow' }, 'Pipeline'),
      el('h1', { class: 'detail-title' }, 'Models'),
      el('div', { class: 'detail-meta' },
        el('span', { class: 'meta-chip' }, `${num(totals.records) ?? 0} attempt(s)`),
        el('span', { class: 'meta-chip' }, `${num(totals.stages) ?? 0} stage(s)`),
        el('span', { class: 'meta-chip' }, `${num(totals.models) ?? 0} model(s)`),
        el('span', { class: 'meta-chip' }, `trust after ${num(data.min_n) ?? '—'} attempts`),
        el('span', { class: 'meta-chip' }, 'quality first, then time, then cost'))));

  if (str(data.error)) {
    view.append(el('p', { class: 'release-mode' }, `Price table problem (costs may be unknown): ${data.error}`));
  }
  if (!stages.length) {
    view.append(el('section', { class: 'panel' },
      el('p', { class: 'empty-note' },
        'No stage attempts recorded yet. Run a reel through the pipeline, then refresh; the table fills in from the run ledger.')));
    dom.main.replaceChildren(view);
    return;
  }

  view.append(buildModelRecommendations(data, stages, personas));
  view.append(el('p', { class: 'perf-footnote muted' },
    'Click a column header to sort. Cost/pass counts every attempt, rework included. Unknown cost is n/a, never zero.'));
  for (const stage of stages) view.append(buildStageModelPanel(stage, personas));
  dom.main.replaceChildren(view);
}

function personaFor(personas, stageId) {
  const record = isPlainObject(personas?.[stageId]) ? personas[stageId] : {};
  return stagePersona({ id: stageId, ...record });
}

function buildModelRecommendations(data, stages, personas) {
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': 'model-rec-heading' } },
    sectionHead('Recommendations', 'Best model per stage', 'model-rec-heading',
      `Suggestions only; apply them through config`));
  const table = el('table', { class: 'report-table model-rec-table' });
  table.append(el('thead', {}, el('tr', {},
    ...['Stage', 'Recommended', 'Alternatives', 'Why'].map((h) => el('th', { attrs: { scope: 'col' } }, h)))));
  const body = el('tbody');
  for (const stage of stages) {
    const recommended = str(stage.recommended);
    const alternatives = Array.isArray(stage.alternatives) ? stage.alternatives.map(str).filter(Boolean) : [];
    const persona = personaFor(personas, stage.stage);
    body.append(el('tr', {},
      el('th', { attrs: { scope: 'row' } },
        el('span', { class: 'stage-persona' }, persona.label || str(stage.stage)),
        stageIdTag(str(stage.stage))),
      el('td', {}, recommended
        ? el('span', {}, el('code', {}, recommended), ' ', badge('recommended', 'passed'))
        : badge(stage.too_few ? 'too few' : 'none', stage.too_few ? 'waiting' : 'muted')),
      el('td', {}, alternatives.length ? alternatives.join(', ') : '—'),
      el('td', {}, str(stage.reason) || '—')));
  }
  table.append(body);
  section.append(el('div', { class: 'table-scroll' }, table));
  if (str(data.policy_source)) {
    section.append(el('p', { class: 'perf-footnote muted' }, `Policy: ${data.policy_source}`));
  }
  return section;
}

function buildStageModelPanel(stage, personas) {
  const rows = sortModelRows(Array.isArray(stage.rows) ? stage.rows.filter(isPlainObject) : []);
  const recommended = str(stage.recommended);
  const persona = personaFor(personas, stage.stage);
  const section = el('section', { class: 'panel', attrs: { 'aria-labelledby': `model-stage-${str(stage.stage)}` } },
    sectionHead('Stage', persona.label || str(stage.stage), `model-stage-${str(stage.stage)}`,
      `${num(stage.attempts) ?? 0} attempt(s), ${num(stage.models) ?? rows.length} model(s)`));

  const roleLine = el('p', { class: 'stage-role-line' }, stageIdTag(str(stage.stage)));
  if (str(persona.summary).trim()) {
    roleLine.append(el('span', { class: 'stage-summary-inline' }, persona.summary.trim()));
  }
  if (str(persona.persona).trim() || str(persona.summary).trim()) section.append(roleLine);

  if (recommended) {
    section.append(el('p', { class: 'perf-footnote' },
      'Recommended: ', el('code', {}, recommended), ` — ${str(stage.reason) || 'best composite'}`));
  } else if (stage.too_few) {
    section.append(el('p', { class: 'perf-footnote muted' }, `No recommendation yet: ${str(stage.reason) || 'too few attempts'}.`));
  }

  const table = el('table', { class: 'report-table model-table' });
  table.append(el('thead', {}, el('tr', {}, ...MODEL_COLUMNS.map((column) => {
    const active = state.modelsSort.key === column.key;
    const label = active ? `${column.label} ${state.modelsSort.dir === 'asc' ? '↑' : '↓'}` : column.label;
    const marker = active ? { 'aria-sort': state.modelsSort.dir === 'asc' ? 'ascending' : 'descending' } : {};
    return el('th', { attrs: { scope: 'col', ...marker } },
      el('button', {
        class: `sort-button${active ? ' is-active' : ''}`,
        attrs: { type: 'button' },
        on: { click: () => setModelSort(column.key) },
      }, label));
  }))));

  const body = el('tbody');
  for (const row of rows) {
    const isRecommended = recommended && str(row.model) === recommended;
    body.append(el('tr', { class: isRecommended ? 'model-row-recommended' : '' },
      el('th', { attrs: { scope: 'row' } },
        el('code', {}, str(row.model) || '—'),
        isRecommended ? el('span', {}, ' ', badge('best', 'passed')) : null,
        !row.trusted ? el('span', {}, ' ', badge('too few', 'waiting')) : null),
      el('td', { class: 'num' }, num(row.composite) === null ? 'n/a' : Number(row.composite).toFixed(3)),
      el('td', { class: 'num' }, num(row.attempts) ?? 0),
      el('td', { class: 'num' }, formatPercent(row.pass_rate)),
      el('td', { class: 'num' }, formatPercent(row.first_pass_rate)),
      el('td', { class: 'num' }, num(row.mean_reviewer_score) === null ? 'n/a' : Number(row.mean_reviewer_score).toFixed(1)),
      el('td', { class: 'num' }, num(row.mean_rework_rounds) === null ? 'n/a' : Number(row.mean_rework_rounds).toFixed(2)),
      el('td', { class: 'num' }, `${num(row.error_counts_by_kind?.quota) ?? 0}/${num(row.error_counts_by_kind?.['no-output']) ?? 0}/${num(row.error_counts_by_kind?.invalid) ?? 0}`),
      el('td', { class: 'num' }, formatSecondsCell(row.median_wall_sec)),
      el('td', { class: 'num' }, formatSecondsCell(row.p90_wall_sec)),
      el('td', {}, tokenPair(row)),
      el('td', { class: 'num' }, formatUsdCell(row.avg_cost_usd)),
      el('td', { class: 'num' }, formatUsdCell(row.cost_per_pass_usd)),
      el('td', {}, row.trusted ? 'yes' : `too few (${num(row.attempts) ?? 0}/${num(state.models?.min_n) ?? '—'})`)));
  }
  table.append(body);
  section.append(el('div', { class: 'table-scroll' }, table));
  return section;
}

function renderModelsError(error) {
  const retry = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'button' },
    on: { click: () => refreshCurrent({ silent: false }) },
  }, 'Try again');
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('div', { class: 'empty-state' },
      el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
      el('h1', { class: 'empty-title' }, "Can't load the model scoreboard"),
      el('p', { class: 'empty-copy' }, messageFor(error)),
      retry)));
}

/* ------------------------------------------------------------------------- */
/* Team: the crew behind the pipeline                                        */
/* ------------------------------------------------------------------------- */

async function loadTeam(seq, signal) {
  const data = await getJson('/api/team', { signal });
  if (seq !== state.requestSeq || state.view !== 'team') return;
  if (!isPlainObject(data)) throw new Error('Unexpected team response.');
  const { generated_at: _ignored, ...rest } = data;
  const fingerprint = JSON.stringify(rest);
  state.team = data;
  if (fingerprint !== state.teamFingerprint || !dom.main.querySelector('.view-team')) {
    state.teamFingerprint = fingerprint;
    renderTeamPreservingScroll();
  }
}

function renderTeamPreservingScroll() {
  const scrollY = window.scrollY;
  renderTeamView();
  window.scrollTo({ top: scrollY, behavior: 'auto' });
}

function renderTeamView() {
  const data = state.team;
  if (!data) return;
  const crew = Array.isArray(data.crew) ? data.crew.filter(isPlainObject) : [];
  const before = crew.filter((member) => member.pipeline === false && str(member.kind) === 'before');
  const pipeline = crew.filter((member) => member.pipeline !== false);
  const after = crew.filter((member) => member.pipeline === false && str(member.kind) !== 'before');

  const view = el('div', { class: 'view view-team' },
    el('header', { class: 'detail-hero' },
      el('p', { class: 'eyebrow' }, 'Pipeline'),
      el('h1', { class: 'detail-title' }, 'The crew making your reels'),
      el('p', { class: 'detail-concept muted' },
        'Each role does one job in order. A role only moves on when its checks pass.'),
      el('div', { class: 'detail-meta' },
        before.length ? el('span', { class: 'meta-chip' }, `${before.length} before the pipeline`) : null,
        el('span', { class: 'meta-chip' }, `${pipeline.length} pipeline role(s)`),
        after.length ? el('span', { class: 'meta-chip' }, `${after.length} around the pipeline`) : null,
        el('span', { class: 'meta-chip' }, 'model and pass rate from the run ledger'))));

  if (str(data.error)) {
    view.append(el('p', { class: 'release-mode' }, `The scoreboard could not be read: ${data.error}`));
  }

  if (!pipeline.length) {
    view.append(el('section', { class: 'panel' },
      el('p', { class: 'empty-note' }, 'No stage personas were found in stages.yaml.')));
    dom.main.replaceChildren(view);
    return;
  }

  if (before.length) {
    const beforeGrid = el('div', { class: 'team-grid team-grid-before' });
    for (const member of before) beforeGrid.append(buildTeamCard(member));
    view.append(el('section', { class: 'panel' },
      sectionHead('First', 'Before the pipeline', 'team-before-heading', 'Finds the next day’s ideas'),
      beforeGrid));
  }

  const grid = el('div', { class: 'team-grid' });
  for (const member of pipeline) grid.append(buildTeamCard(member));
  view.append(el('section', { class: 'panel' },
    sectionHead('In order', 'Pipeline crew', 'team-pipeline-heading', 'Who does what, and with which model'),
    grid));

  if (after.length) {
    const afterGrid = el('div', { class: 'team-grid team-grid-after' });
    for (const member of after) afterGrid.append(buildTeamCard(member));
    view.append(el('section', { class: 'panel' },
      sectionHead('Daily operation', 'Around the pipeline', 'team-after-heading', 'Scouting, publishing and learning'),
      afterGrid));
  }

  dom.main.replaceChildren(view);
}

function buildTeamCard(member) {
  const persona = stagePersona(member);
  const checks = Array.isArray(member.checks)
    ? member.checks.filter((item) => typeof item === 'string' && item.trim())
    : [];
  const model = str(member.model).trim();
  const passRate = num(member.pass_rate);
  const attempts = num(member.attempts) ?? 0;
  const isPipeline = member.pipeline !== false;

  const modelLine = model
    ? el('p', { class: 'team-model' },
      el('span', { class: 'fact-label' }, 'Usually'),
      el('code', {}, model),
      passRate !== null ? el('span', { class: 'team-pass' }, `${formatPercent(passRate)} pass`) : null,
      el('span', { class: 'muted small-text' }, `${attempts} attempt(s)`))
    : el('p', { class: 'team-model muted' }, 'No scoreboard data yet.');

  const idTag = stageIdTag(str(member.id));
  const card = el('article', { class: 'team-card' },
    el('div', { class: 'team-card-head' },
      el('span', { class: 'team-icon', attrs: { 'aria-hidden': 'true' } }, persona.icon || '•'),
      el('div', { class: 'team-card-title' },
        el('h3', {}, persona.persona || persona.id),
        el('div', { class: 'team-tags' },
          idTag,
          isPipeline ? null : el('span', { class: 'stage-id-tag mono' }, 'after pipeline')))),
    str(member.summary).trim() ? el('p', { class: 'team-summary' }, str(member.summary).trim()) : null,
    checks.length ? el('div', { class: 'team-checks' },
      el('p', { class: 'subhead' }, 'Checks'),
      el('ul', {}, ...checks.map((item) => el('li', {}, item)))) : null,
    modelLine);

  return card;
}

function renderTeamError(error) {
  const retry = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'button' },
    on: { click: () => refreshCurrent({ silent: false }) },
  }, 'Try again');
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('div', { class: 'empty-state' },
      el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
      el('h1', { class: 'empty-title' }, "Can't load the crew"),
      el('p', { class: 'empty-copy' }, messageFor(error)),
      retry)));
}

/* ------------------------------------------------------------------------- */
/* Content plan: ideas, work in progress, ready, scheduled, published        */
/* ------------------------------------------------------------------------- */

const PLAN_COLUMN_HINTS = {
  ideas: 'Not yet started',
  'in-production': 'Current role and progress',
  ready: 'Passed, not published',
  scheduled: 'Waiting for its publish time',
  published: 'Live posts and links',
};

async function loadPlan(seq, signal) {
  const data = await getJson('/api/plan', { signal });
  if (seq !== state.requestSeq || state.view !== 'plan') return;
  if (!isPlainObject(data)) throw new Error('Unexpected plan response.');
  const { generated_at: _ignored, ...rest } = data;
  const fingerprint = JSON.stringify(rest);
  state.plan = data;
  if (fingerprint !== state.planFingerprint || !dom.main.querySelector('.view-plan')) {
    state.planFingerprint = fingerprint;
    renderPlanPreservingScroll();
  }
}

function renderPlanPreservingScroll() {
  const scrollY = window.scrollY;
  renderPlanView();
  window.scrollTo({ top: scrollY, behavior: 'auto' });
}

function renderPlanView() {
  const data = state.plan;
  if (!data) return;
  const columns = Array.isArray(data.columns) ? data.columns.filter(isPlainObject) : [];
  const totals = isPlainObject(data.totals) ? data.totals : {};

  const view = el('div', { class: 'view view-plan' },
    el('header', { class: 'detail-hero' },
      el('p', { class: 'eyebrow' }, 'Editorial board'),
      el('h1', { class: 'detail-title' }, 'Content plan'),
      el('p', { class: 'detail-concept muted' },
        'Ideas on the left, finished posts on the right. Live reels appear in the column they have reached.'),
      el('div', { class: 'detail-meta' },
        el('span', { class: 'meta-chip' }, `${num(totals.all) ?? 0} item(s)`),
        ...columns.map((column) => el('span', { class: 'meta-chip' },
          `${str(column.label) || str(column.key)} ${num(column.items?.length) ?? 0}`)))));

  if (str(data.error)) {
    view.append(el('p', { class: 'release-mode' }, str(data.error)));
  }

  const cadence = buildPlanCadencePanel(data);
  if (cadence) view.append(cadence);

  if (!columns.length) {
    view.append(el('section', { class: 'panel' },
      el('p', { class: 'empty-note' },
        'No plan file and no reels found. Add content/plan/plan.yaml or a content/plan/ideas/ folder.')));
    dom.main.replaceChildren(view);
    return;
  }

  const board = el('div', { class: 'plan-board' });
  for (const column of columns) board.append(buildPlanColumn(column));
  view.append(board);

  if (Array.isArray(data.files) && data.files.length) {
    view.append(el('p', { class: 'perf-footnote muted' },
      `Plan files: ${data.files.map(str).filter(Boolean).join(', ')}`));
  }
  dom.main.replaceChildren(view);
}

function buildPlanCadencePanel(data) {
  const roles = Array.isArray(data.roles) ? data.roles.filter(isPlainObject) : [];
  const daily = Array.isArray(data.daily) ? data.daily.filter(isPlainObject) : [];
  if (!roles.length && !daily.length) return null;
  const section = el('section', { class: 'panel plan-cadence' },
    sectionHead('Cadence', 'Nightly scout and daily show', 'plan-cadence-heading', 'How ideas reach the board'));
  if (roles.length) {
    const grid = el('div', { class: 'plan-cadence-roles' });
    for (const role of roles) {
      const checks = Array.isArray(role.checks) ? role.checks.filter((item) => typeof item === 'string' && item.trim()) : [];
      grid.append(el('article', { class: 'plan-cadence-role' },
        el('h3', {}, `${str(role.icon)} ${str(role.persona) || str(role.id)}`.trim()),
        str(role.summary) ? el('p', { class: 'muted' }, str(role.summary)) : null,
        checks.length ? el('ul', {}, ...checks.map((check) => el('li', {}, check))) : null));
    }
    section.append(grid);
  }
  if (daily.length) {
    const latest = daily[0];
    section.append(el('details', { class: 'plan-daily' },
      el('summary', {}, `Latest daily run: ${str(latest.date) || 'unknown'}`),
      el('pre', { class: 'plan-daily-text' }, str(latest.text))));
    if (daily.length > 1) {
      section.append(el('p', { class: 'muted small-text' },
        `${daily.length} recent daily run(s); the newest is shown above.`));
    }
  }
  return section;
}

function buildPlanColumn(column) {
  const key = str(column.key);
  const items = Array.isArray(column.items) ? column.items.filter(isPlainObject) : [];
  const list = el('div', { class: 'plan-column-list' });
  if (!items.length) {
    list.append(el('p', { class: 'empty-note small' }, 'Nothing here yet.'));
  } else {
    for (const item of items) list.append(buildPlanItem(item));
  }
  return el('section', { class: `plan-column plan-column-${key}` },
    el('div', { class: 'plan-column-head' },
      el('h2', { class: 'plan-column-title' }, str(column.label) || key),
      el('span', { class: 'count-pill' }, String(items.length))),
    el('p', { class: 'plan-column-hint muted' },
      PLAN_COLUMN_HINTS[key] || str(column.hint)),
    list);
}

function buildPlanItem(item) {
  const title = str(item.title).trim() || str(item.id) || 'Untitled';
  const hook = str(item.hook).trim();
  const origin = str(item.origin);
  const reelId = str(item.reel_id).trim();
  const date = str(item.target_date).trim();
  const priority = item.priority;
  const category = str(item.category).trim();
  const whyNow = str(item.why_now).trim();
  const refinement = str(item.refinement).trim();
  const score = num(item.score);
  const selected = item.selected === true;
  const sources = Array.isArray(item.sources) ? item.sources.filter(isPlainObject) : [];
  const links = Array.isArray(item.links) ? item.links.filter(isPlainObject) : [];

  const titleNode = reelId
    ? el('a', {
      class: 'plan-item-title-link',
      attrs: { href: `#/reel/${encodeURIComponent(reelId)}` },
    }, title)
    : el('span', {}, title);

  const meta = el('div', { class: 'plan-item-meta' });
  if (date) {
    meta.append(el('span', { class: 'meta-chip' },
      `${str(item.status) === 'scheduled' ? 'Scheduled' : 'Planned'} ${date}`));
  }
  if (priority !== null && priority !== undefined && priority !== '') {
    meta.append(el('span', { class: 'meta-chip' }, `Priority ${priority}`));
  }
  if (category) meta.append(el('span', { class: 'meta-chip' }, category));
  if (score !== null) meta.append(el('span', { class: 'meta-chip' }, `Score ${score.toFixed(1)}`));
  if (selected) meta.append(el('span', { class: 'meta-chip meta-chip-pick' }, 'Selected pick'));
  meta.append(badge(statusLabel(item.status), toneFor(item.status), 'badge-small'));
  if (origin === 'reel') meta.append(el('span', { class: 'stage-id-tag mono' }, reelId));

  const card = el('article', { class: 'plan-item' },
    el('h3', { class: 'plan-item-title' }, titleNode),
    hook ? el('p', { class: 'plan-item-hook' }, hook) : null,
    meta);

  if (whyNow) {
    card.append(el('p', { class: 'plan-item-why' },
      el('span', { class: 'fact-label' }, 'Why now'),
      el('span', {}, whyNow)));
  }
  if (refinement) {
    card.append(el('p', { class: 'plan-item-refinement muted' },
      el('span', { class: 'fact-label' }, 'Refined'),
      el('span', {}, refinement)));
  }

  const stage = item.current_stage;
  if (isPlainObject(stage)) {
    const role = stagePersona(stage);
    card.append(el('p', { class: 'plan-item-role' },
      el('span', { class: 'fact-label' }, 'Now'),
      el('span', { class: 'stage-persona' }, role.label || role.id),
      stage.id ? stageIdTag(stage.id) : null,
      el('span', { class: 'muted' }, statusLabel(stage.status))));
  }
  const progress = isPlainObject(item.progress) ? item.progress : null;
  if (progress) {
    const done = Math.max(0, num(progress.done) ?? 0);
    const total = Math.max(0, num(progress.total) ?? 0);
    if (total) card.append(buildProgress(done, total, title));
  }

  if (sources.length) {
    const sourceList = el('ul', { class: 'plan-sources' });
    for (const source of sources) {
      const name = str(source.name).trim() || str(source.url).trim();
      const url = safeExternalUrl(source.url);
      const tier = str(source.tier).trim();
      sourceList.append(el('li', {},
        url
          ? el('a', { attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' } }, name)
          : el('span', { class: 'muted' }, name),
        tier ? el('span', { class: 'meta-chip meta-chip-tier' }, tier) : null));
    }
    card.append(el('div', { class: 'plan-sources-block' },
      el('p', { class: 'subhead' }, 'Sources'), sourceList));
  }

  if (links.length) {
    const linkList = el('div', { class: 'plan-links' });
    for (const link of links) {
      const url = safeExternalUrl(link.url);
      if (!url) continue;
      linkList.append(el('a', {
        class: 'pub pub-passed',
        attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' },
      }, str(link.label) || 'Open post', el('span', { class: 'ext', attrs: { 'aria-hidden': 'true' } }, ' ↗')));
    }
    if (linkList.childNodes.length) card.append(linkList);
  }

  return card;
}

function renderPlanError(error) {
  const retry = el('button', {
    class: 'btn btn-primary',
    attrs: { type: 'button' },
    on: { click: () => refreshCurrent({ silent: false }) },
  }, 'Try again');
  dom.main.replaceChildren(el('div', { class: 'view' },
    el('div', { class: 'empty-state' },
      el('span', { class: 'empty-mark', attrs: { 'aria-hidden': 'true' } }, '◌'),
      el('h1', { class: 'empty-title' }, "Can't load the content plan"),
      el('p', { class: 'empty-copy' }, messageFor(error)),
      retry)));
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
  if (state.token) {
    dom.tokenBanner.hidden = true;
  } else {
    showTokenBanner(TOKEN_MESSAGE, true);
  }

  dom.refresh.addEventListener('click', () => refreshCurrent({ silent: false }));
  dom.networkRetry.addEventListener('click', () => refreshCurrent({ silent: false }));

  dom.tokenSubmit.addEventListener('click', () => {
    const token = dom.tokenInput.value;
    if (useEnteredToken(token)) {
      // retry the last action if there was one
    }
  });

  dom.tokenInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const token = dom.tokenInput.value;
      useEnteredToken(token);
    }
  });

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
