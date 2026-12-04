// Emberstage Portal SPA

function initPortalTheme() {
  if (state.themeBound) return;
  state.themeBound = true;
  const key = 'emberstage.portal.theme';
  const root = document.documentElement;
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const buttons = document.querySelectorAll('[data-theme-toggle]');
  const modes = {
    dark: { toggled: 'light', label: 'Switch to light mode' },
    light: { toggled: 'dark', label: 'Switch to dark mode' }
  };
  const systemTheme = () => ['light', 'dark'][Number(Boolean(query.matches))];
  const storedTheme = () => {
    try {
      const saved = window.localStorage.getItem(key);
      return ['light', 'dark'].includes(saved) ? saved : '';
    } catch {
      return '';
    }
  };
  function apply(theme) {
    root.dataset.theme = theme;
    const label = modes[theme].label;
    for (const button of buttons) {
      button.setAttribute('aria-label', label);
      button.setAttribute('title', label);
    }
    window.__emberstageBackdrop?.draw(0);
  }
  let preference = storedTheme();
  apply(preference ? preference : systemTheme());
  for (const button of buttons) {
    button.addEventListener('click', () => {
      preference = modes[root.dataset.theme].toggled;
      try { window.localStorage.setItem(key, preference); } catch {}
      apply(preference);
    });
  }
  const followSystem = () => {
    if (!preference) apply(systemTheme());
  };
  if (query.addEventListener) query.addEventListener('change', followSystem);
  else query.addListener(followSystem);
}

function getCookie(name) {
  const value = `; ${document.cookie}`;
  const parts = value.split(`; ${name}=`);
  if (parts.length === 2) return parts.pop().split(';').shift();
  return '';
}

const PROVIDERS = ['youtube', 'twitch', 'facebook'];
const YOUTUBE_LATENCIES = [
  { value: 'normal', label: 'Normal latency' },
  { value: 'low', label: 'Low latency' },
  { value: 'ultraLow', label: 'Ultra-low latency' }
];
const YOUTUBE_PRIVACY = [
  { value: 'private', label: 'Private' },
  { value: 'unlisted', label: 'Unlisted' },
  { value: 'public', label: 'Public' }
];
const BILLING_RETURN_STORAGE_KEY = 'emberstage.billingReturn';
const BILLING_POLL_LIMIT = 4;
const BILLING_POLL_DELAY_MS = 3500;
const FREE_PLAN_FALLBACK = {
  name: 'Free local core',
  amount: 0,
  currency: 'NGN',
  interval: 'monthly',
  maxDevices: 0,
  maxDestinations: 0,
  maxActiveBroadcasts: 0
};

const state = {
  user: null,
  workspaces: [],
  activeWorkspaceId: null,
  activeWorkspaceRole: '',
  activeWorkspace: null,
  providers: {},
  providerTargets: [],
  customTargets: [],
  workspaceMembers: [],
  workspaceInvitations: [],
  authSecuritySessions: [],
  authSecurityNotice: null,
  youtubeModalDrafts: {},
  bulkDetails: null,
  youtubeCreateNeedsRefresh: {},
  youtubeListRefreshRequired: {},
  setup: { ingestServer: '', devices: [], stream: null, destinations: [] },
  selectedDeviceId: '',
  selectedYoutubeTargetId: '',
  youtubeBroadcasts: {},
  youtubeBroadcastSelections: {},
  youtubeThumbnailFiles: {},
  ingestCredentials: null,
  linkCode: null,
  bulkResults: [],
  isRegisterMode: false,
  linkCodeTimerInterval: null,
  listenersBound: false,
  themeBound: false,
  drafts: {
    customTarget: { name: '', stream_url: '', stream_key: '' },
    youtubeCreate: {
      title: '',
      description: '',
      privacyStatus: 'private',
      scheduledStartTime: '',
      latencyPreference: 'normal',
      categoryId: ''
    },
    youtubeUpdate: {
      title: '',
      description: '',
      privacyStatus: 'private',
      latencyPreference: 'normal',
      categoryId: ''
    },
    youtubeBulk: {
      title: '',
      description: '',
      privacyStatus: 'private',
      latencyPreference: 'normal',
      categoryId: '',
      targetIds: []
    }
  },
  billing: {
    workspace: null,
    summaryError: '',
    returnFlow: null,
    pollTimer: null,
    stickyNotice: null
  },
  ui: {
    busy: {},
    sessionChecking: false,
    startupHold: false,
    startupComplete: false,
    authPending: false,
    authGeneration: 0,
    statuses: {},
    activeView: 'overview',
    lastLoadedAt: null,
    modal: {
      open: false,
      resolver: null,
      restoreFocusTo: null,
      card: null
    }
  }
};

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ');

const PORTAL_VIEWS = {
  overview: {
    kicker: 'Portal Studio',
    title: 'Livestreaming',
    subtitle: 'Manage the destinations for this workspace.'
  },
  broadcasts: {
    kicker: 'Portal Studio',
    title: 'Channels & Destinations',
    subtitle: 'Manage streaming destinations and custom RTMP.'
  },
  devices: {
    kicker: 'Portal Studio',
    title: 'Devices',
    subtitle: 'Device access and encoder setup.'
  },
  workspace: {
    kicker: 'Portal Studio',
    title: 'Workspace Settings',
    subtitle: 'Plan, billing, and who can manage this workspace.'
  }
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function titleCase(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

function maskSecret(value) {
  if (!value) return '••••••••';
  const last4 = String(value).slice(-4);
  return `••••••••••••${last4}`;
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function localDateTimeText(date, includeYear) {
  const options = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  if (includeYear) options.year = 'numeric';
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

function formatDateTime(value) {
  const date = parseDate(value);
  return date ? localDateTimeText(date, false) : '—';
}

function formatRelativeTime(value) {
  const date = parseDate(value);
  if (!date) return 'just now';
  const seconds = Math.round((date.getTime() - Date.now()) / 1000);
  const absolute = Math.abs(seconds);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  if (absolute < 60) return rtf.format(Math.round(seconds), 'second');
  if (absolute < 3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (absolute < 86400) return rtf.format(Math.round(seconds / 3600), 'hour');
  return rtf.format(Math.round(seconds / 86400), 'day');
}

function toLocalDateTimeInput(value) {
  const date = parseDate(value);
  if (!date) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalDateTimeInput(value) {
  const date = parseDate(value);
  return date ? date.toISOString() : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatMoneyMinor(amount, currency = 'NGN') {
  const minor = Number(amount);
  if (!Number.isFinite(minor)) return '—';
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: String(currency || 'NGN').toUpperCase(),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(minor / 100);
}

function formatPlanInterval(interval) {
  if (!interval) return 'month';
  const normalized = String(interval).toLowerCase();
  if (normalized === 'monthly') return 'month';
  if (normalized === 'yearly' || normalized === 'annual') return 'year';
  return normalized.replace(/ly$/, '') || 'month';
}

function formatPlanPrice(plan) {
  if (!plan) return '—';
  const amount = Number(plan.amount || 0);
  if (!Number.isFinite(amount) || amount <= 0) return 'Free';
  return `${formatMoneyMinor(amount, plan.currency)}/${formatPlanInterval(plan.interval)}`;
}

function formatPaidUntil(value) {
  const date = parseDate(value);
  return date ? localDateTimeText(date, true) : 'No paid access recorded';
}

function operatorMark(email) {
  const local = String(email || '').split('@')[0].replace(/[^a-z0-9]/gi, '');
  return (local.slice(0, 2) || 'ES').toUpperCase();
}

function roleLabel(role) {
  const normalized = String(role || '').toLowerCase();
  if (normalized === 'owner') return 'Workspace owner';
  if (normalized === 'finance') return 'Finance';
  if (normalized === 'operator') return 'Operator';
  return 'Workspace member';
}

function isBillingManager(role = state.activeWorkspaceRole) {
  return ['owner', 'finance'].includes(String(role || '').toLowerCase());
}

function currentBillingMode() {
  return state.billing.workspace?.mode || state.billing.publicPlan?.mode || 'unconfigured';
}

function billingModeLabel(mode) {
  if (mode === 'test') return 'Test mode';
  if (mode === 'live') return 'Live mode';
  return 'Checkout not configured';
}

function billingModeCopy(mode) {
  if (mode === 'test') return 'Test mode is on. No real card charge should happen from this workspace.';
  if (mode === 'live') return isCheckoutAvailable() ? 'Live payments · charged in NGN through Paystack.' : 'Live keys configured; checkout is not currently available.';
  return 'Checkout is disabled until Paystack is configured on the server.';
}

function isCheckoutAvailable() {
  return !!state.billing.workspace?.checkoutAvailable;
}

function clearBillingPollTimer() {
  if (state.billing.pollTimer) {
    clearTimeout(state.billing.pollTimer);
    state.billing.pollTimer = null;
  }
}

function setBillingStickyNotice(type, message) {
  state.billing.stickyNotice = message ? { type, message } : null;
}

function consumeBillingStickyNotice() {
  const notice = state.billing.stickyNotice;
  state.billing.stickyNotice = null;
  return notice;
}

function safeWorkspaceMatches(workspaceId) {
  return !!workspaceId && !!state.activeWorkspaceId && String(workspaceId) === String(state.activeWorkspaceId);
}

function saveBillingReturnFlow(flow) {
  try {
    window.sessionStorage?.setItem(BILLING_RETURN_STORAGE_KEY, JSON.stringify(flow));
  } catch (_) {}
}

function readBillingReturnFlow() {
  try {
    const raw = window.sessionStorage?.getItem(BILLING_RETURN_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function clearBillingReturnFlow() {
  state.billing.returnFlow = null;
  clearBillingPollTimer();
  try {
    window.sessionStorage?.removeItem(BILLING_RETURN_STORAGE_KEY);
  } catch (_) {}
}

async function loadPublicBillingPlan() {
  try {
    const result = await apiCall('GET', '/api/billing/plan');
    state.billing.publicPlan = result || null;
  } catch (_) {
    state.billing.publicPlan = {
      plan: { name: 'Emberstage Pro', amount: 300000, currency: 'NGN', interval: 'monthly', maxDevices: 3, maxDestinations: 3, maxActiveBroadcasts: 1 },
      checkoutAvailable: false,
      checkoutUnavailableReason: 'Billing plan details are not available yet.',
      mode: 'unconfigured'
    };
  }
}

function getWorkspaceEntitlement() {
  const workspaceBilling = state.billing.workspace;
  if (workspaceBilling?.entitlement) return workspaceBilling.entitlement;
  return {
    plan: 'free',
    paidUntil: null,
    cancelAtPeriodEnd: false,
    canStream: false,
    maxDevices: 0,
    maxDestinations: 0,
    maxActiveBroadcasts: 0
  };
}

function getWorkspacePlan() {
  const publicPlan = state.billing.workspace?.plan || state.billing.publicPlan?.plan;
  if (!publicPlan) return { ...FREE_PLAN_FALLBACK };
  return {
    ...FREE_PLAN_FALLBACK,
    ...publicPlan,
    maxDevices: Number(publicPlan.maxDevices ?? FREE_PLAN_FALLBACK.maxDevices),
    maxDestinations: Number(publicPlan.maxDestinations ?? FREE_PLAN_FALLBACK.maxDestinations),
    maxActiveBroadcasts: Number(publicPlan.maxActiveBroadcasts ?? FREE_PLAN_FALLBACK.maxActiveBroadcasts)
  };
}

function getWorkspaceSubscription() {
  return state.billing.workspace?.subscription || {
    status: 'none',
    manageAvailable: false
  };
}

function billingCheckoutReason() {
  const workspaceBilling = state.billing.workspace;
  if (!workspaceBilling) return 'Billing details are still loading.';
  if (workspaceBilling.checkoutAvailable) return '';
  return 'Billing is temporarily unavailable.';
}

function billingReturnStatusType(flow) {
  if (flow.lastError) return 'danger';
  if (flow.checking) return 'pending';
  return 'warning';
}

function billingReturnMessage(flow, attemptsRemaining) {
  if (flow.lastError) return flow.lastError;
  if (flow.checking) return 'Checking Paystack return with the server before showing success…';
  if (attemptsRemaining) return 'Payment is still pending verification. You can retry now or wait a moment.';
  return 'Verification stayed pending. Retry manually if Paystack already charged your card.';
}

function renderBillingReturnNotice() {
  const flow = state.billing.returnFlow;
  if (!flow || flow.resolved) return '';
  const attemptsRemaining = Math.max(BILLING_POLL_LIMIT - Number(flow.attempts || 0), 0);
  const statusType = billingReturnStatusType(flow);
  const message = billingReturnMessage(flow, attemptsRemaining);
  return `
    <div class="billing-return-notice inline-status inline-status-${escapeHtml(statusType)}">
      <div>
        <strong>Billing return</strong>
        <span>${escapeHtml(message)}</span>
      </div>
      <div class="panel-actions panel-actions-wrap">
        <button class="btn btn-secondary" type="button" data-action="billing-manual-retry" ${flow.checking ? 'disabled' : ''}>${flow.checking ? 'Checking…' : 'Retry verification'}</button>
        <button class="btn btn-secondary" type="button" data-action="billing-dismiss-return" ${flow.checking ? 'disabled' : ''}>Dismiss</button>
      </div>
    </div>
  `;
}

function billingVerifyMessage(active) {
  if (active) return 'Payment verified. Pro access is active for this workspace.';
  return 'Payment verified. Its paid period has ended or access is unavailable; review your subscription.';
}

async function applyVerifiedBilling(flow, result) {
  flow.resolved = true;
  const active = result.entitlement?.canStream === true;
  const message = billingVerifyMessage(active);
  setBillingStickyNotice(active ? 'success' : 'warning', message);
  clearBillingReturnFlow();
  await loadWorkspaceData({ silent: true, force: true });
  setStatus('billing', active ? 'success' : 'warning', message);
  renderSubscriptionPanel();
}

function scheduleBillingRecheck(flow, pendingMessage) {
  setStatus('billing', 'pending', pendingMessage);
  flow.checking = false;
  saveBillingReturnFlow(flow);
  clearBillingPollTimer();
  state.billing.pollTimer = setTimeout(() => verifyBillingReturn(), BILLING_POLL_DELAY_MS);
  renderSubscriptionPanel();
}

function canPollBillingReturn(flow, options) {
  if (flow.attempts >= BILLING_POLL_LIMIT) return false;
  return !options.manualOnly;
}

function billingPendingMessage(result) {
  if (result?.message) return result.message;
  if (result?.statusMessage) return result.statusMessage;
  return 'Verification is still pending.';
}

function beginBillingVerify(flow) {
  flow.checking = true;
  flow.attempts = Number(flow.attempts || 0) + 1;
  flow.lastError = '';
  saveBillingReturnFlow(flow);
  setStatus('billing', 'pending', 'Checking payment status…');
  renderSubscriptionPanel();
}

function finishBillingVerify() {
  if (state.billing.returnFlow) {
    state.billing.returnFlow.checking = false;
    saveBillingReturnFlow(state.billing.returnFlow);
  }
  renderSubscriptionPanel();
}

async function completeBillingVerify(flow, result) {
  flow.lastResult = result || null;
  if (!result?.verified) return false;
  await applyVerifiedBilling(flow, result);
  return true;
}

function reportPendingBilling(flow, result, options) {
  const pendingMessage = billingPendingMessage(result);
  if (canPollBillingReturn(flow, options)) {
    scheduleBillingRecheck(flow, pendingMessage);
    return;
  }
  flow.lastError = pendingMessage;
  setStatus('billing', 'warning', pendingMessage);
}

async function verifyBillingReturn(options = {}) {
  const flow = state.billing.returnFlow;
  if (!flow) return;
  if (flow.checking) return;
  if (flow.resolved) return;
  if (!safeWorkspaceMatches(flow.workspaceId)) {
    flow.lastError = 'This payment return belongs to a different workspace. Switch to that workspace to verify it.';
    renderSubscriptionPanel();
    return;
  }
  beginBillingVerify(flow);
  try {
    const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/billing/verify`, { reference: flow.reference });
    if (!safeWorkspaceMatches(flow.workspaceId)) return;
    if (await completeBillingVerify(flow, result)) return;
    reportPendingBilling(flow, result, options);
  } catch (error) {
    flow.lastError = apiErrorMessage(error);
    setStatus('billing', 'danger', flow.lastError);
  } finally {
    finishBillingVerify();
  }
}

async function resumeBillingReturnFlowIfNeeded() {
  if (state.billing.returnFlow?.resolved) return;
  if (!state.billing.returnFlow) state.billing.returnFlow = readBillingReturnFlow();
  const flow = state.billing.returnFlow;
  if (!flow) return;

  const matchedWorkspace = state.workspaces.find((workspace) => String(workspace.id) === String(flow.workspaceId));
  if (!matchedWorkspace) {
    flow.lastError = 'This payment return is for a workspace you do not belong to.';
    saveBillingReturnFlow(flow);
    renderSubscriptionPanel();
    return;
  }

  if (!safeWorkspaceMatches(flow.workspaceId)) {
    state.activeWorkspaceId = matchedWorkspace.id;
  }

  await loadWorkspaceData({ silent: true, force: true });
  await verifyBillingReturn();
}

function isBusy(key) {
  return !!state.ui.busy[key];
}

function setBusy(key, busy, options = {}) {
  if (busy) state.ui.busy[key] = options.visual === false ? 'silent' : true;
  else delete state.ui.busy[key];
  syncLoader();
}

function foregroundBusy() {
  return Object.values(state.ui.busy).some((value) => value === true) || state.ui.authPending === true;
}

function appViewOpen() {
  const app = document.getElementById('app-view');
  return !!app && app.style.display === 'grid';
}

const STARTUP_CYCLE_MS = 3600;

function startupReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

function beginStartupHold() {
  state.ui.startupHold = !state.ui.startupComplete && !startupReducedMotion();
  state.ui.startupHoldStartedAt = state.ui.startupHold ? Date.now() : 0;
}

function clearStartupHold() {
  state.ui.startupHold = false;
  if (state.ui.startupHoldTimer) {
    clearTimeout(state.ui.startupHoldTimer);
    state.ui.startupHoldTimer = 0;
  }
}

function finishStartupPresentation() {
  if (state.ui.sessionChecking) return;
  if (state.ui.startupHold && !startupReducedMotion()) {
    const started = state.ui.startupHoldStartedAt || 0;
    const wait = Math.max(0, STARTUP_CYCLE_MS - (Date.now() - started));
    if (wait > 0) {
      if (!state.ui.startupHoldTimer) {
        state.ui.startupHoldTimer = setTimeout(() => {
          state.ui.startupHoldTimer = 0;
          state.ui.startupHold = false;
          revealStartupView();
        }, wait);
      }
      syncLoader();
      return;
    }
  }
  clearStartupHold();
  revealStartupView();
}

function overlayStillUp(loadingView) {
  return !!loadingView && loadingView.hidden !== true && loadingView.style.display !== 'none';
}

function fadeOutLoadingView(loadingView, finishReveal) {
  if (!overlayStillUp(loadingView) || startupReducedMotion()) {
    finishReveal();
    return;
  }
  if (loadingView.classList.contains('is-fading')) return;
  loadingView.classList.add('is-fading');
  let dropped = false;
  const drop = () => {
    if (dropped) return;
    dropped = true;
    loadingView.removeEventListener('transitionend', onFade);
    finishReveal();
  };
  const onFade = (event) => {
    if (event.target !== loadingView) return;
    if (event.propertyName !== 'opacity') return;
    drop();
  };
  loadingView.addEventListener('transitionend', onFade);
  window.setTimeout(drop, 500);
}

function startupViewName() {
  if (state.ui.startupView) return state.ui.startupView;
  return state.user ? 'app' : 'auth';
}

function revealStartupView() {
  const viewName = startupViewName();
  const loadingView = document.getElementById('portal-loading');
  const finishReveal = () => {
    state.ui.startupComplete = true;
    if (loadingView) {
      loadingView.hidden = true;
      loadingView.style.display = 'none';
      loadingView.classList.remove('is-fading');
    }
    syncLoader();
  };
  fadeOutLoadingView(loadingView, finishReveal);
  if (viewName === 'auth') {
    document.getElementById('auth-view').style.display = 'flex';
    document.getElementById('app-view').style.display = 'none';
    renderAuthView();
  } else {
    document.getElementById('auth-view').style.display = 'none';
    document.getElementById('app-view').style.display = 'grid';
    setActiveView(activeViewFromLocation(), { skipHash: true });
    updateLastSyncLabel();
  }
  window.__emberstageBackdrop?.start();
}

function loaderFlags(loading) {
  // Only the first session check may cover the portal with the startup backdrop.
  const sessionOn = !state.ui.startupComplete && (state.ui.sessionChecking === true || state.ui.startupHold === true);
  const overlayUp = overlayStillUp(loading);
  return { sessionOn, overlayUp, pendingOn: !sessionOn && !overlayUp && (state.ui.sessionChecking === true || foregroundBusy()) };
}

function loaderSlot(flags) {
  if (flags.sessionOn || flags.overlayUp) return document.getElementById('portal-loading-slot');
  if (!flags.pendingOn) return null;
  return document.getElementById(appViewOpen() ? 'app-pending-slot' : 'auth-pending-slot');
}

function parkLoader(loader, park, slot) {
  if (!loader || !park) return;
  if (!slot) {
    loader.hidden = true;
    if (loader.parentElement !== park) park.appendChild(loader);
    setLoaderBusy(false);
    return;
  }
  slot.hidden = false;
  if (loader.parentElement !== slot) slot.appendChild(loader);
  loader.hidden = false;
  setLoaderBusy(true);
}

function syncLoader() {
  const loading = document.getElementById('portal-loading');
  const flags = loaderFlags(loading);
  document.querySelectorAll('[data-loader-slot]').forEach((slot) => {
    slot.hidden = true;
  });
  if (loading && !flags.overlayUp) {
    loading.hidden = !flags.sessionOn;
    loading.style.display = flags.sessionOn ? 'grid' : 'none';
  }
  parkLoader(document.getElementById('emberstage-loader'), document.getElementById('emberstage-loader-park'), loaderSlot(flags));
}

const abortControllers = new Set();

function trackAbort() {
  const controller = new AbortController();
  abortControllers.add(controller);
  controller.signal.addEventListener('abort', () => abortControllers.delete(controller), { once: true });
  return controller;
}

function releaseAbort(controller) {
  abortControllers.delete(controller);
}

function abortTracked() {
  for (const controller of Array.from(abortControllers)) controller.abort();
}

function setLoaderBusy(on) {
  const region = document.getElementById(appViewOpen() ? 'app-view' : 'auth-view');
  if (region) {
    if (on) region.setAttribute('aria-busy', 'true');
    else region.removeAttribute('aria-busy');
  }
  const container = document.getElementById('app-container');
  if (container && state.ui.sessionChecking) container.setAttribute('aria-busy', 'true');
  else if (container) container.removeAttribute('aria-busy');
}

function setStatus(key, type, message) {
  state.ui.statuses[key] = { type, message };
}

function clearStatus(key) {
  delete state.ui.statuses[key];
}

function renderStatus(key) {
  const status = state.ui.statuses[key];
  if (!status?.message) return '';
  return `<div class="inline-status inline-status-${escapeHtml(status.type)}">${escapeHtml(status.message)}</div>`;
}

function apiErrorMessage(error) {
  return error?.message || 'Something went wrong.';
}

function requestHeaders(method, body) {
  const headers = { Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const csrfToken = getCookie('_csrf');
  if (csrfToken && ['POST', 'PUT', 'DELETE'].includes(method.toUpperCase())) {
    headers['X-CSRF-Token'] = csrfToken;
  }
  return headers;
}

function pathKeepsSession(pathname) {
  return pathname.includes('/api/auth/login') || pathname.includes('/api/auth/register');
}

function handleUnauthorized(response, path) {
  if (response.status !== 401) return false;
  if (pathKeepsSession(path)) return false;
  state.user = null;
  if (!path.includes('/api/auth/verify-email')) showView('auth');
  return true;
}

async function apiCall(method, path, body = null, options = {}) {
  const response = await fetch(path, {
    method,
    headers: requestHeaders(method, body),
    body: body ? JSON.stringify(body) : undefined,
    signal: options.signal
  });

  if (handleUnauthorized(response, path)) return null;

  const text = await response.text();
  const data = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const error = new Error(data.error || 'API request failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

function showView(viewName) {
  if (viewName === 'auth') stopIncomingPreview();
  state.ui.startupView = viewName;
  state.ui.sessionChecking = false;
  if (state.ui.startupHold) {
    finishStartupPresentation();
    return;
  }
  if (viewName === 'auth') {
    document.getElementById('auth-view').style.display = 'flex';
    document.getElementById('app-view').style.display = 'none';
    renderAuthView();
    syncLoader();
    return;
  }
  document.getElementById('auth-view').style.display = 'none';
  document.getElementById('app-view').style.display = 'grid';
  setActiveView(activeViewFromLocation(), { skipHash: true });
  updateLastSyncLabel();
  syncLoader();
}

function showAlert(message, type = 'danger') {
  const alertEl = document.getElementById('app-alert');
  alertEl.textContent = message;
  alertEl.className = `alert alert-${type}`;
  alertEl.style.display = 'block';
}

function hideAlert() {
  const alertEl = document.getElementById('app-alert');
  alertEl.style.display = 'none';
  alertEl.textContent = '';
}

function billingReturnParamsComplete(status, workspaceId, reference) {
  return status === 'return' && Boolean(workspaceId) && Boolean(reference);
}

function currentBillingReferenceFromLocation() {
  const params = new URLSearchParams(window.location?.search || '');
  const status = String(params.get('billing') || '').toLowerCase();
  const workspaceId = params.get('workspaceId') || '';
  const reference = params.get('reference') || params.get('trxref') || '';
  if (!billingReturnParamsComplete(status, workspaceId, reference)) return null;
  return { workspaceId, reference, status: 'return' };
}

function clearBillingReturnQuery() {
  if (!window.history?.replaceState || !window.location) return;
  const url = new URL(window.location.href);
  url.searchParams.delete('billing');
  url.searchParams.delete('workspaceId');
  url.searchParams.delete('reference');
  url.searchParams.delete('trxref');
  window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash || '#workspace'}`);
}

function primeBillingReturnFlowFromLocation() {
  const incoming = currentBillingReferenceFromLocation();
  if (!incoming) return;
  state.billing.returnFlow = {
    workspaceId: incoming.workspaceId,
    reference: incoming.reference,
    attempts: 0,
    checking: false,
    resolved: false,
    lastResult: null,
    lastError: ''
  };
  saveBillingReturnFlow(state.billing.returnFlow);
  clearBillingReturnQuery();
}

const VERIFY_FRAGMENT = /^#verify-email=([a-f0-9]{64})$/;
let pendingVerifyToken = '';
let verifyLinkInvalid = false;
let verificationAvailable = true;
let registerMailSent = null;
let confirmBusy = false;
let authNotice = null;
let verifiedEmail = '';
let authFlow = { mode: '', email: '', methods: [] };
let authFeatureConfig = {};
const ACCOUNT_AUTH_PROVIDERS = ['google', 'facebook'];
let accountAuthConfig = {};
let accountAuthPending = '';
let accountAuthNavigationTimer = null;
const ACCOUNT_AUTH_NOTICES = Object.freeze({
  AUTH_SIGNUP_REQUIRED: 'No account uses this sign-in yet. Choose Create an account, then continue with your provider.',
  AUTH_EXISTING_SIGNIN_REQUIRED: 'An account with this email already exists. Use its existing sign-in method.',
  AUTH_EMAIL_REQUIRED: 'Your provider did not share an email address. Allow email access, or create an account with email.',
  AUTH_PROVIDER_DENIED: 'Sign-in was cancelled. You can try again.',
  AUTH_PROVIDER_FAILED: 'Provider sign-in could not be completed. Try again.',
  AUTH_CALLBACK_INVALID: 'This sign-in request expired or could not be verified. Try again.',
  AUTH_SIGNOUT_REQUIRED: 'Sign out of your current account before choosing another sign-in method.',
  AUTH_PROVIDER_UNAVAILABLE: 'This sign-in method is unavailable right now. Use another available method.',
  AUTH_RATE_LIMITED: 'Too many sign-in attempts. Try again shortly.',
  AUTH_BUSY: 'Sign-in is busy right now. Try again shortly.',
  VERIFICATION_EMAIL_UNAVAILABLE: 'Confirmation email is unavailable right now. Try again later.',
  VERIFICATION_EMAIL_SEND_FAILED: 'We could not send the confirmation email. Use Resend confirmation.',
  VERIFICATION_EMAIL_RATE_LIMITED: 'You can request another confirmation later.'
});

function takeAccountAuthNoticeFromLocation() {
  const search = new URLSearchParams(window.location?.search || '');
  if (!search.has('error')) return;
  const marker = search.getAll('error').length === 1 ? search.get('error') : '';
  if (Object.hasOwn(ACCOUNT_AUTH_NOTICES, marker)) authNotice = { type: 'danger', message: ACCOUNT_AUTH_NOTICES[marker] };
  // Never reflect or retain provider error descriptions in the address bar.
  search.delete('error');
  search.delete('error_description');
  const query = search.toString();
  window.history?.replaceState({}, '', `${window.location.pathname || '/app'}${query ? `?${query}` : ''}${window.location.hash || ''}`);
}

function accountProviderReady(provider) {
  const entry = accountAuthConfig[provider];
  return entry?.enabled === true && entry.startUrl === `/api/auth/${provider}/start` &&
    entry.signupUrl === `/api/auth/${provider}/start?intent=signup`;
}

function resetAccountAuthPending() {
  if (accountAuthNavigationTimer !== null) window.clearTimeout(accountAuthNavigationTimer);
  accountAuthNavigationTimer = null;
  accountAuthPending = '';
  const submit = document.getElementById('auth-submit-btn');
  if (submit) submit.disabled = state.ui.authPending;
  updateAuthMethodsVisibility();
}

function accountAuthBlocked(provider, mode) {
  if (!ACCOUNT_AUTH_PROVIDERS.includes(provider)) return true;
  if (!accountProviderReady(provider)) return true;
  if (!AUTH_TOGGLE_MODES.includes(mode)) return true;
  if (state.user) return true;
  if (state.ui.sessionChecking) return true;
  if (state.ui.startupHold) return true;
  return Boolean(state.ui.authPending) || Boolean(accountAuthPending);
}

function startAccountAuth(provider) {
  const mode = authCardMode();
  if (accountAuthBlocked(provider, mode)) return;
  accountAuthPending = provider;
  authNotice = null;
  const submit = document.getElementById('auth-submit-btn');
  if (submit) submit.disabled = true;
  paintAuthAlert();
  updateAuthMethodsVisibility();
  // Same-tab server initiation; never a popup, provider token, or stored draft.
  accountAuthNavigationTimer = window.setTimeout(() => {
    resetAccountAuthPending();
    authNotice = { type: 'danger', message: 'Sign-in did not open. Try again.' };
    paintAuthAlert();
  }, 10_000);
  try { window.location.href = mode === 'register' ? accountAuthConfig[provider].signupUrl : accountAuthConfig[provider].startUrl; }
  catch {
    resetAccountAuthPending();
    authNotice = { type: 'danger', message: 'Sign-in could not open. Try again.' };
    paintAuthAlert();
  }
}

function clearVerifyFragment() {
  const location = window.location;
  if (!location) return;
  const path = `${location.pathname || '/app'}${location.search || ''}`;
  if (window.history?.replaceState) window.history.replaceState({}, '', path);
  else location.hash = '';
}

function takeVerifyTokenFromLocation() {
  const hash = String(window.location?.hash || '');
  if (!hash.startsWith('#verify-email=')) return;
  clearVerifyFragment();
  const match = hash.match(VERIFY_FRAGMENT);
  if (!match) {
    pendingVerifyToken = '';
    verifyLinkInvalid = true;
    return;
  }
  pendingVerifyToken = match[1];
  verifyLinkInvalid = false;
}

function accountEmail() {
  return state.user?.email || verifiedEmail || '';
}

const AUTH_CARD_MODE_RULES = [
  [() => authFlow.mode === 'otp', 'otp'],
  [() => authFlow.mode === 'two-factor', 'two-factor'],
  [() => confirmBusy, 'confirming'],
  [() => verifyLinkInvalid, 'invalid'],
  [() => Boolean(pendingVerifyToken && state.user), 'confirm'],
  [() => Boolean(state.user?.emailVerificationRequired), 'check-email'],
  [() => Boolean(verifiedEmail && !state.user), 'verified'],
  [() => Boolean(pendingVerifyToken), 'sign-in-to-confirm'],
  [() => Boolean(state.isRegisterMode && verificationAvailable), 'register']
];

function authCardMode() {
  const match = AUTH_CARD_MODE_RULES.find(([applies]) => applies());
  return match ? match[1] : 'signin';
}

function confirmationHold(user = state.user) {
  return !!(user?.emailVerificationRequired || pendingVerifyToken || verifyLinkInvalid);
}

function paintAuthAlert() {
  const alertEl = document.getElementById('auth-alert');
  if (!alertEl) return;
  if (!authNotice?.message) {
    alertEl.style.display = 'none';
    alertEl.textContent = '';
    return;
  }
  alertEl.textContent = authNotice.message;
  alertEl.className = `alert alert-${authNotice.type === 'success' ? 'success' : 'danger'}`;
  alertEl.style.display = 'block';
}

function showAuthEmail(email) {
  const block = document.getElementById('auth-confirm-email-block');
  const value = document.getElementById('auth-confirm-email');
  if (!block || !value) return;
  if (!email) {
    block.hidden = true;
    value.textContent = '';
    return;
  }
  block.hidden = false;
  value.textContent = email;
}

const AUTH_PANEL_MODES = ['check-email', 'confirm', 'confirming', 'invalid', 'otp', 'two-factor'];
const AUTH_CONFIRM_MODES = ['check-email', 'confirm', 'confirming', 'invalid'];
const AUTH_TOGGLE_MODES = ['signin', 'register'];

function checkEmailSubcopy() {
  if (registerMailSent === false) return 'We could not send the confirmation email. Use Resend confirmation.';
  if (!verificationAvailable) return 'Confirmation email is unavailable right now. You can try Resend confirmation later.';
  return 'Confirm your email to continue. Open your confirmation link, or use Resend confirmation.';
}

const AUTH_MODE_COPY = {
  register: {
    modeLabel: 'Register',
    title: 'Create your workspace',
    subcopy: () => 'Create the workspace this account will manage.',
    submit: 'Create workspace',
    toggleCopy: 'Already have an account?',
    toggleLink: 'Sign in instead'
  },
  'sign-in-to-confirm': {
    modeLabel: 'Confirm email',
    title: 'Sign in to confirm your email',
    subcopy: () => 'Sign in with the account that owns this link. The link is not used until you press Confirm email.',
    submit: 'Sign In',
    toggleCopy: 'Need an account?',
    toggleLink: 'Create an account'
  },
  verified: {
    modeLabel: 'Sign in',
    title: 'Email confirmed',
    subcopy: (email) => `${email} is confirmed. Sign in to continue.`,
    submit: 'Sign In',
    toggleCopy: '',
    toggleLink: 'Back to sign in',
    forceToggle: true
  },
  'check-email': {
    modeLabel: 'Check your email',
    title: 'Check your email',
    subcopy: () => checkEmailSubcopy()
  },
  confirm: {
    modeLabel: 'Confirm email',
    title: 'Confirm email',
    subcopy: (email) => `Confirm ${email} with this link. Opening it did not confirm the address. If the link belongs to this account, press Confirm email to finish. You will need to sign in again afterward.`
  },
  confirming: {
    modeLabel: 'Confirm email',
    title: 'Confirming your email',
    subcopy: (email) => `Confirming ${email}. Stay on this page.`
  },
  otp: {
    modeLabel: 'One-time code',
    title: 'Check your email',
    subcopy: (email) => `Enter the six-digit code sent to ${authFlow.email || email || 'your email'}.`
  },
  'two-factor': {
    modeLabel: 'Two-factor',
    title: 'Verify it is you',
    subcopy: () => 'Enter a code from your authenticator app, or use a backup code.'
  },
  invalid: {
    modeLabel: 'Link not valid',
    title: "This link can't be used",
    subcopy: () => 'Sign in, then use Resend confirmation to send a new link.'
  },
  signin: {
    modeLabel: 'Sign in',
    title: 'Welcome back',
    subcopy: () => 'Sign in to manage your workspace and production decks.',
    submit: 'Sign In',
    toggleCopy: 'Need an account?',
    toggleLink: 'Create an account'
  }
};

function authViewElements() {
  return {
    workspaceGroup: document.getElementById('workspace-group'),
    modeLabel: document.getElementById('auth-mode-label'),
    authTitle: document.getElementById('auth-title'),
    authSubcopy: document.getElementById('auth-subcopy'),
    submitBtn: document.getElementById('auth-submit-btn'),
    toggleCopy: document.getElementById('auth-toggle-copy'),
    toggleLink: document.getElementById('auth-toggle-link'),
    form: document.getElementById('auth-form'),
    confirmPanel: document.getElementById('auth-confirm'),
    confirmButton: document.getElementById('auth-confirm-primary'),
    confirmStatus: document.getElementById('auth-confirm-status'),
    confirmBack: document.getElementById('auth-confirm-back-row'),
    otpPanel: document.getElementById('auth-otp-panel'),
    twoFactorPanel: document.getElementById('auth-two-factor-panel'),
    magicButton: document.getElementById('magic-link-auth-button'),
    turnstileSlot: document.getElementById('auth-turnstile-slot')
  };
}

const CONFIRM_CONTROL_STATES = {
  resend: { label: 'Resend confirmation', busy: null, status: '', backHidden: false },
  confirm: { label: 'Confirm email', busy: 'false', status: '', backHidden: false },
  confirming: { label: 'Confirm email', busy: 'true', status: 'Confirming…', backHidden: true },
  invalid: { label: 'Back to sign in', busy: 'false', status: '', backHidden: true }
};

function paintConfirmControls(email, els, controlState) {
  const spec = CONFIRM_CONTROL_STATES[controlState];
  if (email !== null) showAuthEmail(email);
  if (els.confirmButton) {
    els.confirmButton.hidden = false;
    els.confirmButton.disabled = spec.busy === 'true';
    els.confirmButton.textContent = spec.label;
    if (spec.busy !== null) els.confirmButton.setAttribute('aria-busy', spec.busy);
  }
  if (els.confirmStatus) {
    els.confirmStatus.hidden = !spec.status;
    els.confirmStatus.textContent = spec.status;
  }
  if (els.confirmBack) els.confirmBack.hidden = spec.backHidden;
}

function paintInvalidConfirmControls(els) {
  paintConfirmControls('', els, 'invalid');
  if (!authNotice) {
    authNotice = { type: 'danger', message: 'This confirmation link is expired or invalid. It was not used.' };
  }
}

const AUTH_MODE_CONTROLS = {
  'check-email': (email, els) => paintConfirmControls(email, els, 'resend'),
  confirm: (email, els) => paintConfirmControls(email, els, 'confirm'),
  confirming: (email, els) => paintConfirmControls(email, els, 'confirming'),
  invalid: (_email, els) => paintInvalidConfirmControls(els)
};

function applyAuthModeCopy(els, copy, mode, email) {
  setTextIfPresent(els.modeLabel, copy.modeLabel);
  setTextIfPresent(els.authTitle, copy.title);
  setTextIfPresent(els.authSubcopy, copy.subcopy(email));
  if (copy.submit) setTextIfPresent(els.submitBtn, copy.submit);
  if (copy.toggleCopy !== undefined) setTextIfPresent(els.toggleCopy, copy.toggleCopy);
  if (copy.toggleLink) setTextIfPresent(els.toggleLink, copy.toggleLink);
  if (copy.forceToggle) applyVerifiedToggle(els);
  const controls = AUTH_MODE_CONTROLS[mode];
  if (controls) controls(email, els);
}

function setTextIfPresent(element, text) {
  if (element) element.textContent = text;
}

function applyVerifiedToggle(els) {
  if (els.toggleCopy) els.toggleCopy.hidden = true;
  if (els.toggleLink) els.toggleLink.hidden = false;
}

function applyAuthShellVisibility(els, mode) {
  if (els.form) els.form.hidden = AUTH_PANEL_MODES.includes(mode);
  if (els.confirmPanel) els.confirmPanel.hidden = !AUTH_CONFIRM_MODES.includes(mode);
  if (els.otpPanel) els.otpPanel.hidden = mode !== 'otp';
  if (els.twoFactorPanel) els.twoFactorPanel.hidden = mode !== 'two-factor';
  if (els.workspaceGroup) els.workspaceGroup.style.display = mode === 'register' ? 'block' : 'none';
}

function applyAuthFeatureVisibility(els) {
  if (els.magicButton) {
    els.magicButton.hidden = !authFeatureConfig.magicLink || !verificationAvailable;
    els.magicButton.disabled = Boolean(state.ui.authPending) || Boolean(accountAuthPending);
  }
  if (els.turnstileSlot) els.turnstileSlot.hidden = !authFeatureConfig.captcha;
  if (els.toggleCopy) els.toggleCopy.hidden = !verificationAvailable;
  if (els.toggleLink) els.toggleLink.hidden = !verificationAvailable;
}

function applyAuthMethodsPanel(isPanel) {
  if (!isPanel) {
    updateAuthMethodsVisibility();
    return;
  }
  const methods = document.getElementById('auth-methods');
  const divider = document.getElementById('auth-divider');
  if (methods) methods.hidden = true;
  if (divider) divider.hidden = true;
}

function renderAuthView() {
  if (!verificationAvailable) state.isRegisterMode = false;
  const mode = authCardMode();
  const email = accountEmail();
  const els = authViewElements();
  applyAuthShellVisibility(els, mode);
  applyAuthFeatureVisibility(els);
  applyAuthModeCopy(els, AUTH_MODE_COPY[mode] || AUTH_MODE_COPY.signin, mode, email);
  paintAuthAlert();
  applyAuthMethodsPanel(AUTH_PANEL_MODES.includes(mode));
}

function accountProviderBlocked() {
  return Boolean(accountAuthPending) || Boolean(state.ui.authPending) || Boolean(state.user);
}

function paintProviderReason(provider, visible, ready) {
  const reason = document.getElementById(`${provider}-auth-reason`);
  if (!reason) return;
  reason.hidden = !visible || ready;
  reason.textContent = ready ? '' : `${titleCase(provider)} sign-in is unavailable right now.`;
}

function paintAccountProviderButton(provider, visible) {
  const button = document.getElementById(`${provider}-auth-button`);
  if (!button) return;
  const ready = accountProviderReady(provider);
  const busy = accountAuthPending === provider;
  button.hidden = !visible;
  button.style.display = visible ? '' : 'none';
  button.disabled = !ready || accountProviderBlocked();
  button.setAttribute('aria-busy', busy ? 'true' : 'false');
  const spinner = button.querySelector?.('[data-account-spinner]');
  if (spinner) spinner.hidden = !busy;
  paintProviderReason(provider, visible, ready);
}

function updateAuthMethodsVisibility() {
  const visible = AUTH_TOGGLE_MODES.includes(authCardMode());
  for (const provider of ACCOUNT_AUTH_PROVIDERS) paintAccountProviderButton(provider, visible);
  const methods = document.getElementById('auth-methods');
  const divider = document.getElementById('auth-divider');
  if (methods) methods.hidden = !visible;
  if (divider) divider.hidden = !visible;
  const toggle = document.getElementById('auth-toggle-link');
  if (toggle) toggle.setAttribute('aria-disabled', accountProviderBlocked() ? 'true' : 'false');
}

function normalizeViewName(viewName) {
  return PORTAL_VIEWS[viewName] ? viewName : 'overview';
}

function currentViewName() {
  return normalizeViewName(state.ui.activeView);
}

function placeChannelsPanel(viewName) {
  const panel = document.getElementById('channels-panel');
  if (!panel) return;
  const onChannelsPage = viewName === 'broadcasts';
  const shell = panel.querySelector('.channels-panel-shell');
  shell?.classList.toggle('is-page', onChannelsPage);
  shell?.classList.toggle('is-rail', !onChannelsPage);
  const manage = panel.querySelector('[data-channel-management]');
  if (manage) manage.hidden = onChannelsPage;
  const slot = document.getElementById(onChannelsPage ? 'channels-page-slot' : 'channels-live-slot');
  if (!slot) return;
  if (panel.parentElement === slot) return;
  const active = document.activeElement;
  const restore = active && panel.contains(active) ? active : null;
  slot.appendChild(panel);
  panel.hidden = false;
  restore?.focus();
}

function applyViewHeader(nextView, viewMeta) {
  const titleEl = document.getElementById('view-title');
  const subtitleEl = document.getElementById('view-subtitle');
  const kickerEl = document.getElementById('view-kicker');
  const appView = document.getElementById('app-view');
  if (titleEl) {
    titleEl.textContent = viewMeta.title;
    titleEl.classList.toggle('is-page-title', nextView === 'broadcasts');
  }
  if (subtitleEl) subtitleEl.textContent = viewMeta.subtitle;
  if (kickerEl) kickerEl.textContent = viewMeta.kicker;
  if (!appView) return;
  appView.classList.toggle('is-channels', nextView === 'broadcasts');
  appView.classList.toggle('is-livestream', nextView === 'overview');
}

function applyViewSections(nextView) {
  document.querySelectorAll?.('.portal-view').forEach((section) => {
    const active = section.dataset.view === nextView;
    section.hidden = !active;
    section.classList?.toggle('is-active', active);
  });
  document.querySelectorAll?.('[data-action="open-view"]').forEach((button) => {
    const active = button.dataset.view === nextView;
    button.classList.toggle('nav-link-active', active);
    button.classList.toggle('mobile-nav-link-active', active);
    button.setAttribute('aria-current', active ? 'page' : 'false');
  });
}

function updateViewHash(nextView, skipHash) {
  if (skipHash) return;
  if (!window.location) return;
  const desk = deskReturnPending() ? '?desk=1' : '';
  window.history.replaceState({}, '', `${window.location.pathname}${desk}#${nextView}`);
}

function setActiveView(viewName, options = {}) {
  const nextView = normalizeViewName(viewName);
  state.ui.activeView = nextView;
  applyViewHeader(nextView, PORTAL_VIEWS[nextView]);
  applyViewSections(nextView);
  if (nextView === 'workspace' && state.user) renderAuthSecurityPanel();
  placeChannelsPanel(nextView);
  updateViewHash(nextView, options.skipHash);
  syncIncomingPreview();
}

function activeViewFromLocation() {
  const hash = String(window.location?.hash || '').replace(/^#/, '');
  return normalizeViewName(hash || state.ui.activeView);
}

function updateLastSyncLabel() {
  const label = document.getElementById('last-sync-label');
  if (!label) return;
  label.textContent = state.ui.lastLoadedAt
    ? `Last sync: ${formatRelativeTime(state.ui.lastLoadedAt)}`
    : 'Last sync: waiting';
}

function isSetupLocked() {
  return !!state.setup?.stream;
}

function currentStreamStatus() {
  return state.setup?.stream?.status || null;
}

function currentStreamDeviceId() {
  return state.setup?.stream?.device_id || '';
}

function selectedDevice() {
  return (state.setup.devices || []).find((device) => device.id === state.selectedDeviceId) || null;
}

function allDestinations() {
  return Array.isArray(state.setup?.destinations) ? state.setup.destinations : [];
}

function selectedDestinations() {
  return allDestinations().filter((destination) => destination.selected);
}

function youtubeTargets() {
  return state.providerTargets.filter((target) => target.provider === 'youtube');
}

function selectedYoutubeTarget() {
  return youtubeTargets().find((target) => target.id === state.selectedYoutubeTargetId) || null;
}

function findDestinationById(id) {
  return allDestinations().find((destination) => destination.id === id) || null;
}

function selectedBroadcastFor(targetId, selectedId) {
  const list = state.youtubeBroadcasts[targetId] || [];
  const found = list.find((broadcast) => broadcast.id === selectedId);
  if (found) return found;
  const destination = findDestinationById(targetId);
  if (destination?.broadcast?.id === selectedId) return destination.broadcast;
  return { id: selectedId, title: 'Selected Broadcast' };
}

function getSelectedBroadcastForTarget(targetId) {
  const selectedId = state.youtubeBroadcastSelections[targetId];
  if (selectedId) return selectedBroadcastFor(targetId, selectedId);
  const destination = findDestinationById(targetId);
  if (destination?.broadcast?.id) return destination.broadcast;
  return null;
}

function selectedYoutubeBroadcast() {
  return getSelectedBroadcastForTarget(state.selectedYoutubeTargetId);
}

function hydrateDraftsFromBroadcast(broadcast) {
  if (!broadcast) return;
  state.drafts.youtubeUpdate = {
    title: broadcast.title || '',
    description: broadcast.description || '',
    privacyStatus: String(broadcast.privacyStatus || 'private').toLowerCase(),
    latencyPreference: broadcast.latencyPreference || 'normal',
    categoryId: broadcast.categoryId || ''
  };
}

function devicesInclude(devices, id) {
  return devices.some((device) => device.id === id);
}

function preferredDevice(devices) {
  return devices.find((device) => device.status === 'active') || devices[0];
}

function reconcileSelectedDevice() {
  const devices = state.setup.devices || [];
  const streamDeviceId = currentStreamDeviceId();
  if (streamDeviceId && devicesInclude(devices, streamDeviceId)) {
    state.selectedDeviceId = streamDeviceId;
    return;
  }
  const keepCurrent = Boolean(state.selectedDeviceId) && devicesInclude(devices, state.selectedDeviceId);
  if (keepCurrent) return;
  state.selectedDeviceId = preferredDevice(devices)?.id || '';
}

function reconcileYoutubeTargets(ytTargets) {
  const known = ytTargets.some((target) => target.id === state.selectedYoutubeTargetId);
  if (!known) state.selectedYoutubeTargetId = ytTargets[0]?.id || '';
  ytTargets.forEach((target) => {
    const destination = findDestinationById(target.id);
    if (destination?.broadcast?.id) state.youtubeBroadcastSelections[target.id] = destination.broadcast.id;
  });
}

function reconcileBulkTargets(ytTargets) {
  const bulkIds = state.drafts.youtubeBulk.targetIds;
  if (!bulkIds.length) {
    state.drafts.youtubeBulk.targetIds = selectedDestinations()
      .filter((destination) => destination.provider === 'youtube')
      .map((destination) => destination.id);
    return;
  }
  state.drafts.youtubeBulk.targetIds = bulkIds.filter((id) => ytTargets.some((target) => target.id === id));
}

function reconcileSelections() {
  reconcileSelectedDevice();
  const ytTargets = youtubeTargets();
  reconcileYoutubeTargets(ytTargets);
  reconcileBulkTargets(ytTargets);
  const selected = selectedYoutubeBroadcast();
  if (selected) hydrateDraftsFromBroadcast(selected);
}

function readVerificationAvailable(authConfig) {
  if (!authConfig?.emailVerification) return verificationAvailable;
  return authConfig.emailVerification.available !== false;
}

function applyAccountAuthConfig(authConfig) {
  for (const provider of ACCOUNT_AUTH_PROVIDERS) {
    const entry = authConfig?.[provider];
    accountAuthConfig[provider] = { enabled: entry?.enabled === true, startUrl: entry?.startUrl, signupUrl: entry?.signupUrl };
  }
  verificationAvailable = readVerificationAvailable(authConfig);
  authFeatureConfig = authConfig?.features || {};
}

function applyAuth0Button(auth0Button, authConfig) {
  if (!auth0Button) return;
  const enabled = Boolean(authConfig?.auth0?.enabled);
  auth0Button.hidden = !enabled;
  auth0Button.style.display = enabled ? '' : 'none';
  const unbound = !auth0Button.hidden && !auth0Button.dataset.ready;
  if (!unbound) return;
  auth0Button.dataset.ready = 'true';
  auth0Button.addEventListener('click', () => {
    window.location.href = '/api/auth/auth0/start';
  });
}

function hideAuth0Button(auth0Button) {
  if (!auth0Button) return;
  auth0Button.hidden = true;
  auth0Button.style.display = 'none';
}

function authViewIsVisible() {
  if (state.ui.sessionChecking) return false;
  if (state.ui.startupHold) return false;
  return document.getElementById('auth-view')?.style.display !== 'none';
}

async function configureProductAuth() {
  const auth0Button = document.getElementById('auth0-auth-button');
  accountAuthConfig = {};

  try {
    const response = await fetch('/api/auth/config', { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('AUTH_CONFIG_UNAVAILABLE');
    const authConfig = await response.json();
    applyAccountAuthConfig(authConfig);
    applyAuth0Button(auth0Button, authConfig);
  } catch (_) {
    accountAuthConfig = {};
    hideAuth0Button(auth0Button);
  } finally {
    if (authViewIsVisible()) renderAuthView();
    else updateAuthMethodsVisibility();
  }
}

let workspaceDataLoad = null;

function deskReturnPending() {
  return new URLSearchParams(location.search).get('desk') === '1' || sessionStorage.getItem('emberstage-desk-return') === '1';
}

function deskReturnPort() {
  const port = Number(new URLSearchParams(location.search).get('port'));
  if (!Number.isInteger(port)) return 0;
  if (port < 1024) return 0;
  if (port > 65535) return 0;
  return port;
}

async function returnDeskLink() {
  if (!deskReturnPending()) return;
  if (!state.activeWorkspaceId) return;
  if (sessionStorage.getItem('emberstage-desk-link-issued') === '1') return;
  sessionStorage.setItem('emberstage-desk-link-issued', '1');
  sessionStorage.setItem('emberstage-desk-return', '1');
  const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/devices/link-code`, { name: 'This Desk' });
  if (!result.linkCode) return;
  sessionStorage.setItem('emberstage-desk-link', result.linkCode);
  const port = deskReturnPort();
  if (port) {
    location.href = `http://127.0.0.1:${port}/callback?code=${encodeURIComponent(result.linkCode)}`;
    return;
  }
  const overlay = document.createElement('div');
  overlay.id = 'desk-return-overlay';
  overlay.innerHTML = `
    <h2>Return to Emberstage Desk</h2>
    <p>You are signed in. Continue to pair this computer.</p>
    <button class="btn btn-primary" type="button">Open Emberstage Desk</button>`;
  overlay.querySelector('button').addEventListener('click', () => {
    const code = sessionStorage.getItem('emberstage-desk-link') || '';
    sessionStorage.removeItem('emberstage-desk-link');
    sessionStorage.removeItem('emberstage-desk-return');
    sessionStorage.removeItem('emberstage-desk-link-issued');
    overlay.remove();
    location.href = `emberstage://link?code=${encodeURIComponent(code)}`;
  });
  document.body.appendChild(overlay);
}

function loadWorkspaceData(options = {}) {
  resetBulkDetailsForWorkspace();
  const workspaceId = state.activeWorkspaceId;
  if (!workspaceId) return Promise.resolve(false);
  if (!options.force && workspaceDataLoad?.workspaceId === workspaceId) return workspaceDataLoad.promise;
  const load = { workspaceId };
  load.promise = fetchWorkspaceData(options, workspaceId).then(async (loaded) => {
    if (!loaded) return false;
    await returnDeskLink();
    return true;
  }).finally(() => {
    if (workspaceDataLoad === load) workspaceDataLoad = null;
  });
  workspaceDataLoad = load;
  return load.promise;
}

function clearConnectedProviderPendingStatuses() {
  for (const [provider, details] of Object.entries(state.providers)) {
    const key = `provider-${provider}`;
    const pending = details.connected === true && Boolean(state.ui.statuses[key]?.oauthPending);
    if (pending) clearStatus(key);
  }
}

function applyWorkspaceIdentity(workspaceResult) {
  if (!workspaceResult?.success) return;
  state.activeWorkspace = workspaceResult.workspace;
  state.activeWorkspaceRole = workspaceResult.role || state.activeWorkspaceRole;
}

function applyWorkspaceSetup(setupResult, providersResult) {
  resetBulkDetailsForWorkspace();
  state.setup = {
    ...(setupResult || { ingestServer: '', stream: null, destinations: [] }),
    devices: (setupResult?.devices || []).filter((device) => device.status !== 'revoked')
  };
  state.providers = providersResult?.providers || {};
  if (providersResult?.success === true) clearConnectedProviderPendingStatuses();
}

function applyWorkspaceTargets(targetsResult, customTargetsResult) {
  state.providerTargets = Array.isArray(targetsResult) ? targetsResult : [];
  state.customTargets = customTargetsResult?.targets || [];
}

function applyWorkspacePayloads(data) {
  applyWorkspaceIdentity(data.workspaceResult);
  applyWorkspaceSetup(data.setupResult, data.providersResult);
  applyWorkspaceTargets(data.targetsResult, data.customTargetsResult);
  state.billing.workspace = data.billingResult || null;
  state.billing.summaryError = '';
  applyWorkspaceMembers(data.membersResult, data.invitationsResult);
}

async function loadSelectedYoutubeBroadcasts() {
  if (!state.selectedYoutubeTargetId) return;
  await ensureYoutubeBroadcasts(state.selectedYoutubeTargetId, { silent: true });
}

function workspacePlanLabel() {
  if (getWorkspaceEntitlement().plan !== 'pro') return 'Free';
  const plan = getWorkspacePlan();
  return `${plan.name || 'Emberstage Pro'} · ${formatPlanPrice(plan)}`;
}

function paintWorkspaceHeader() {
  const pro = getWorkspaceEntitlement().plan === 'pro';
  document.getElementById('header-workspace-name').textContent = state.activeWorkspace?.name || 'Workspace';
  document.getElementById('header-user-email').textContent = state.user?.email || '—';
  document.getElementById('header-user-role').textContent = roleLabel(state.activeWorkspaceRole);
  document.getElementById('header-workspace-plan').textContent = workspacePlanLabel();
  const mark = document.getElementById('header-user-mark');
  if (mark) mark.textContent = operatorMark(state.user?.email);
  const upgrade = document.getElementById('studio-upgrade-btn');
  if (upgrade) upgrade.hidden = pro;
}

async function fetchWorkspaceData(options, workspaceId) {
  if (!state.activeWorkspaceId) return false;
  try {
    const [workspaceResult, setupResult, providersResult, targetsResult, customTargetsResult, billingResult, membersResult, invitationsResult] = await Promise.all([
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}`),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/streams/setup`),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/providers`),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/providers/targets`),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/streams/custom-targets`),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/billing`),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/members`).catch(() => null),
      apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/invitations`).catch(() => null)
    ]);

    if (state.activeWorkspaceId !== workspaceId) return false;
    if (!state.user) return false;
    applyWorkspacePayloads({ workspaceResult, setupResult, providersResult, targetsResult, customTargetsResult, billingResult,
      membersResult, invitationsResult });
    paintWorkspaceHeader();
    reconcileSelections();
    renderApp();
    state.ui.lastLoadedAt = new Date().toISOString();
    updateLastSyncLabel();

    await loadSelectedYoutubeBroadcasts();
    return true;
  } catch (error) {
    state.billing.summaryError = apiErrorMessage(error);
    if (!options.silent) showAlert(`Error loading workspace details: ${apiErrorMessage(error)}`);
    return false;
  }
}

function statusChip(label, tone) {
  return `<span class="status-chip status-chip-${escapeHtml(tone)}">${escapeHtml(label)}</span>`;
}

function meterPill(label, tone) {
  return `<span class="meter-pill meter-pill-${escapeHtml(tone)}">${escapeHtml(label)}</span>`;
}

function providerReceivingPill(destination) {
  if (destination?.provider === 'youtube') {
    const receiving = destination?.delivery?.streamStatus || 'unknown';
    return meterPill(`Receiving ${titleCase(receiving)}`, toneForReceiving(receiving));
  }
  return meterPill('Provider state via platform', 'muted');
}

function providerLivePill(destination) {
  if (destination?.provider === 'youtube') {
    const live = destination?.delivery?.broadcastStatus || 'unknown';
    return meterPill(`Live ${titleCase(live)}`, toneForBroadcast(live));
  }
  return meterPill('Public live state via platform', 'muted');
}

function toneForRelay(value) {
  if (value === 'relaying') return 'success';
  if (value === 'starting') return 'warning';
  if (value === 'stalled' || value === 'failed') return 'danger';
  if (value === 'stopped') return 'muted';
  return 'muted';
}

function toneForReceiving(value) {
  if (value === 'active') return 'success';
  if (value === 'created' || value === 'ready') return 'warning';
  if (value === 'error' || value === 'inactive') return 'danger';
  return 'muted';
}

const BROADCAST_DANGER_TONES = ['live', 'livestarting'];
const BROADCAST_WARNING_TONES = ['ready', 'teststarting', 'testing'];

function toneForBroadcast(value) {
  const normalized = String(value || '').toLowerCase();
  if (BROADCAST_DANGER_TONES.includes(normalized)) return 'danger';
  if (BROADCAST_WARNING_TONES.includes(normalized)) return 'warning';
  return 'muted';
}

function sessionLockCopy() {
  if (!isSetupLocked()) return '';
  return `<div class="lock-note">Setup-changing actions are locked while the current stream session is ${escapeHtml(currentStreamStatus())}. End broadcast stays available below. Automatic go-live permissions are set before the session starts.</div>`;
}

function deviceHasKey(device) {
  return !!device?.ingest_key_last4;
}

function countWithNoun(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function isDestinationLive(destination) {
  return String(destination.delivery?.broadcastStatus || '').toLowerCase() === 'live';
}

const INGEST_LINES = {
  streaming: { tone: 'warning', chip: 'Ingest', line: 'Incoming encoder signal detected.' },
  reserved: { tone: 'warning', chip: 'Reserved', line: 'Session reserved. Waiting for encoder bytes.' }
};

function liveStatusLine() {
  const selected = selectedDestinations();
  const live = selected.filter(isDestinationLive).length;
  if (live) return { tone: 'danger', chip: 'Live', line: `${countWithNoun(live, 'destination')} marked live` };
  const ingest = INGEST_LINES[state.setup.stream?.status];
  if (ingest) return ingest;
  if (!selected.length) return { tone: 'muted', chip: 'Offline', line: 'No signal' };
  return { tone: 'muted', chip: 'Standby', line: `${countWithNoun(selected.length, 'destination')} approved. No signal yet.` };
}

function renderCommandStage() {
  const status = liveStatusLine();
  const chip = document.getElementById('active-session-chip');
  const line = document.getElementById('command-stage-title');
  const tally = document.getElementById('sidebar-ingest-tally');
  if (chip) {
    chip.className = `status-chip status-chip-${status.tone}`;
    chip.textContent = status.chip;
  }
  if (line) line.textContent = status.line;
  if (tally) {
    tally.className = `ingest-tone-${status.tone}`;
    tally.innerHTML = `<i></i>${escapeHtml(status.chip)}`;
  }
  const grid = document.getElementById('command-stage-grid');
  if (grid) grid.innerHTML = '';
  syncIncomingPreview();
}

// Private incoming monitor. No destination or encoder commands belong here.
const incomingPreview = {
  epoch: 0, identity: '', streamId: '', manifest: '', phase: 'unavailable',
  timer: null, request: null, hls: null, mediaListeners: [], frameCallback: null, mediaEpoch: 0, mediaTimer: null,
  attempts: 0, busy: false, paused: false, terminal: false, playingObserved: false
};
const PREVIEW_POLL_LIMIT = 30;
const PREVIEW_COPY = {
  offline: ['No incoming stream', 'Finish channel setup, then start your encoder.'],
  loading: ['Loading preview', 'Waiting for the incoming preview.'],
  buffering: ['Loading preview', 'The incoming preview is buffering.'],
  playing: ['Receiving video', ''],
  paused: ['Preview paused', 'Resume to watch the incoming stream.'],
  unavailable: ['Preview unavailable', 'We couldn’t load the incoming preview.']
};

function incomingPreviewAllowed() {
  return [state.setup?.preview?.enabled === true, Boolean(state.user), Boolean(state.activeWorkspaceId),
    ['owner', 'operator'].includes(String(state.activeWorkspaceRole).toLowerCase()),
    state.ui.activeView === 'overview', document.visibilityState === 'visible', appViewOpen()].every(Boolean);
}

function incomingPreviewIdentity() {
  return JSON.stringify([state.activeWorkspaceId, state.setup?.stream?.id || '',
    state.user?.id || state.user?.email || '', state.activeWorkspaceRole]);
}

function validPreviewManifest(value, workspaceId, streamId) {
  if (![typeof value === 'string', Boolean(workspaceId), Boolean(streamId)].every(Boolean)) return '';
  const prefix = `/api/workspaces/${encodeURIComponent(workspaceId)}/streams/${encodeURIComponent(streamId)}/preview/`;
  if (!value.startsWith(prefix)) return '';
  const suffix = value.slice(prefix.length);
  if (!/^g_[a-f0-9]{24}\/index\.m3u8$/.test(suffix)) return '';
  const url = new URL(value, window.location.origin);
  if (!previewUrlSafe(url)) return '';
  return url.pathname === value ? value : '';
}

function validPreviewMediaUrl(value, manifest) {
  const url = new URL(value, window.location.origin);
  const directory = manifest.slice(0, manifest.lastIndexOf('/') + 1);
  return previewUrlSafe(url) && url.pathname.startsWith(directory);
}

function previewUrlSafe(url) {
  return [url.origin === window.location.origin, !url.search, !url.hash, !url.username, !url.password].every(Boolean);
}

function previewNode(id) { return document.getElementById(id); }

function previewText(id, text) {
  const node = previewNode(id);
  if (node) node.textContent = text;
}

function previewHidden(id, hidden) {
  const node = previewNode(id);
  if (node) node.hidden = hidden;
}

function paintIncomingPreview(phase, copy = '') {
  incomingPreview.phase = phase;
  const [label, instruction] = PREVIEW_COPY[phase] || PREVIEW_COPY.unavailable;
  previewText('preview-status', label);
  previewHidden('preview-empty', phase === 'playing');
  previewText('preview-empty-title', label);
  previewText('preview-empty-copy', copy || instruction);
  previewHidden('preview-controls', !['playing', 'buffering', 'paused'].includes(phase));
  previewHidden('preview-retry', phase !== 'unavailable' || !incomingPreviewAllowed());
  previewHidden('preview-delay', state.setup?.preview?.enabled !== true);
  previewHidden('preview-fullscreen', !previewFullscreenAvailable());
  previewText('preview-play', phase === 'paused' ? 'Resume preview' : 'Pause preview');
}

function removePreviewListeners(video) {
  for (const [name, listener] of incomingPreview.mediaListeners) video?.removeEventListener?.(name, listener);
  incomingPreview.mediaListeners = [];
  if (incomingPreview.frameCallback !== null) video?.cancelVideoFrameCallback?.(incomingPreview.frameCallback);
  incomingPreview.frameCallback = null;
}

function previewVideoAction(method, ...args) {
  const video = previewNode('live-preview');
  if (typeof video?.[method] === 'function') video[method](...args);
}

function unloadIncomingMedia() {
  incomingPreview.mediaEpoch++;
  clearTimeout(incomingPreview.mediaTimer);
  incomingPreview.mediaTimer = null;
  incomingPreview.playingObserved = false;
  removePreviewListeners(previewNode('live-preview'));
  incomingPreview.hls?.stopLoad();
  incomingPreview.hls?.destroy();
  incomingPreview.hls = null;
  incomingPreview.manifest = '';
  previewVideoAction('pause');
  previewVideoAction('removeAttribute', 'src');
  previewVideoAction('load');
}

function stopIncomingPreview() {
  incomingPreview.epoch++;
  clearTimeout(incomingPreview.timer);
  incomingPreview.timer = null;
  incomingPreview.request?.abort();
  incomingPreview.request = null;
  incomingPreview.busy = false;
  unloadIncomingMedia();
  if (!incomingPreviewAllowed()) exitIncomingFullscreen();
}

function failIncomingPreview() {
  stopIncomingPreview();
  incomingPreview.terminal = true;
  paintIncomingPreview('unavailable');
}

function syncIncomingPreview() {
  if (!incomingPreviewAllowed()) {
    stopIncomingPreview();
    incomingPreview.identity = '';
    incomingPreview.paused = false;
    incomingPreview.terminal = false;
    paintIncomingPreview('unavailable', 'Incoming preview is not available for this workspace.');
    return;
  }
  const identity = incomingPreviewIdentity();
  if (incomingPreview.identity === identity) return;
  stopIncomingPreview();
  incomingPreview.identity = identity;
  incomingPreview.streamId = '';
  incomingPreview.attempts = 0;
  incomingPreview.paused = false;
  incomingPreview.terminal = false;
  const video = previewNode('live-preview');
  if (video) { video.muted = true; video.volume = 0; video.playsInline = true; }
  updatePreviewAudio();
  paintIncomingPreview('loading');
  pollIncomingPreview();
}

function schedulePreviewPoll(delay) {
  clearTimeout(incomingPreview.timer);
  if (!previewPollingAllowed()) return;
  incomingPreview.timer = setTimeout(pollIncomingPreview, delay);
}

function previewResponseCurrent(epoch) {
  return epoch === incomingPreview.epoch && incomingPreviewAllowed()
    && incomingPreview.identity === incomingPreviewIdentity() && !incomingPreview.paused;
}

async function previewApi(method, path, epoch) {
  const controller = new AbortController();
  incomingPreview.request = controller;
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const result = await apiCall(method, path, method === 'POST' ? {} : null, { signal: controller.signal });
    return previewResponseCurrent(epoch) ? result?.preview : null;
  } finally {
    clearTimeout(timeout);
    if (incomingPreview.request === controller) incomingPreview.request = null;
  }
}

function previewStatusSupported(preview) {
  return preview?.enabled === true && ['offline', 'idle', 'starting', 'ready', 'unavailable'].includes(preview.state);
}

function previewPollingAllowed() {
  return [incomingPreviewAllowed(), !incomingPreview.paused, !incomingPreview.terminal].every(Boolean);
}

async function acquireIncomingPreview(preview, epoch) {
  if (typeof preview.streamId !== 'string' || !preview.streamId) throw new Error('Invalid preview stream');
  const workspace = encodeURIComponent(state.activeWorkspaceId);
  const stream = encodeURIComponent(preview.streamId);
  incomingPreview.streamId = preview.streamId;
  return previewApi('POST', `/api/workspaces/${workspace}/streams/${stream}/preview/start`, epoch);
}

function showOfflinePreview() {
  unloadIncomingMedia();
  incomingPreview.streamId = '';
  incomingPreview.attempts = 0;
  paintIncomingPreview('offline');
  schedulePreviewPoll(10000);
}

function previewGenerationChanged(preview) {
  const manifest = validPreviewManifest(preview.manifestUrl, state.activeWorkspaceId, preview.streamId);
  if (preview.streamId !== incomingPreview.streamId) return true;
  if (!manifest || !incomingPreview.manifest) return false;
  return manifest !== incomingPreview.manifest;
}

function showReadyPreview(preview, epoch) {
  const manifest = validPreviewManifest(preview.manifestUrl, state.activeWorkspaceId, incomingPreview.streamId);
  if (!manifest) { failIncomingPreview(); return; }
  incomingPreview.attempts = 0;
  if (incomingPreview.manifest !== manifest) attachIncomingPreview(manifest, epoch);
  schedulePreviewPoll(10000);
}

function processPreviewStatus(preview, epoch) {
  if (!previewStatusSupported(preview)) { failIncomingPreview(); return; }
  if (preview.state === 'unavailable') { failIncomingPreview(); return; }
  if (preview.state === 'ready') { showReadyPreview(preview, epoch); return; }
  paintIncomingPreview('loading');
  if (++incomingPreview.attempts >= PREVIEW_POLL_LIMIT) { failIncomingPreview(); return; }
  schedulePreviewPoll(2000);
}

async function processIncomingPreview(preview, epoch) {
  if (!previewStatusSupported(preview)) { failIncomingPreview(); return; }
  if (preview.state === 'offline') { showOfflinePreview(); return; }
  if (preview.state === 'unavailable') { failIncomingPreview(); return; }
  if (previewGenerationChanged(preview)) {
    unloadIncomingMedia();
    paintIncomingPreview('loading');
    preview = await acquireIncomingPreview(preview, epoch);
  }
  if (!preview) return;
  if (!previewResponseCurrent(epoch)) return;
  processPreviewStatus(preview, epoch);
}

async function pollIncomingPreview() {
  if (!previewPollingAllowed()) return;
  if (incomingPreview.busy) return;
  const epoch = incomingPreview.epoch;
  incomingPreview.busy = true;
  try {
    const workspace = encodeURIComponent(state.activeWorkspaceId);
    const preview = await previewApi('GET', `/api/workspaces/${workspace}/streams/preview`, epoch);
    if (preview && previewResponseCurrent(epoch)) await processIncomingPreview(preview, epoch);
  } catch {
    if (previewResponseCurrent(epoch)) failIncomingPreview();
  } finally {
    if (epoch === incomingPreview.epoch) incomingPreview.busy = false;
  }
}

function nativeSafariPreview(video) {
  const ua = window.navigator?.userAgent || '';
  return /Version\/[\d.]+.*Safari\//.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Edg|Android/.test(ua)
    && Boolean(video.canPlayType?.('application/vnd.apple.mpegurl'));
}

function previewMediaCurrent(epoch, mediaEpoch) {
  return previewResponseCurrent(epoch) && incomingPreview.mediaEpoch === mediaEpoch;
}

function previewMediaWatchdog(epoch, mediaEpoch) {
  if (incomingPreview.mediaTimer) return;
  incomingPreview.mediaTimer = setTimeout(() => {
    if (previewMediaCurrent(epoch, mediaEpoch)) failIncomingPreview();
  }, 30000);
}

function previewDecoded(video, epoch, mediaEpoch) {
  const decoded = [previewMediaCurrent(epoch, mediaEpoch), incomingPreview.playingObserved,
    !video.paused, video.readyState >= 2, video.videoWidth > 0].every(Boolean);
  if (!decoded) return;
  clearTimeout(incomingPreview.mediaTimer);
  incomingPreview.mediaTimer = null;
  paintIncomingPreview('playing');
}

function previewBuffering(epoch, mediaEpoch) {
  if (!previewMediaCurrent(epoch, mediaEpoch)) return;
  paintIncomingPreview('buffering');
  previewMediaWatchdog(epoch, mediaEpoch);
}

function failCurrentPreviewMedia(epoch, mediaEpoch) {
  if (previewMediaCurrent(epoch, mediaEpoch)) failIncomingPreview();
}

function listenIncomingVideo(video, epoch, mediaEpoch) {
  const listeners = {
    playing: () => {
      if (!previewMediaCurrent(epoch, mediaEpoch)) return;
      incomingPreview.playingObserved = true;
      if (video.requestVideoFrameCallback) {
        incomingPreview.frameCallback = video.requestVideoFrameCallback(() => previewDecoded(video, epoch, mediaEpoch));
      } else previewDecoded(video, epoch, mediaEpoch);
    },
    timeupdate: () => previewTimeUpdate(video, epoch, mediaEpoch),
    waiting: () => previewBuffering(epoch, mediaEpoch),
    ended: () => failCurrentPreviewMedia(epoch, mediaEpoch),
    error: () => failCurrentPreviewMedia(epoch, mediaEpoch)
  };
  for (const [name, listener] of Object.entries(listeners)) {
    video.addEventListener(name, listener);
    incomingPreview.mediaListeners.push([name, listener]);
  }
}

function previewTimeUpdate(video, epoch, mediaEpoch) {
  if (!video.requestVideoFrameCallback) previewDecoded(video, epoch, mediaEpoch);
}

function playIncomingVideo(video, epoch, mediaEpoch) {
  try {
    const promise = video.play();
    promise?.catch(() => pauseIncomingVideo(epoch, mediaEpoch));
  } catch {
    pauseIncomingVideo(epoch, mediaEpoch);
  }
}

function pauseIncomingVideo(epoch, mediaEpoch) {
  if (!previewMediaCurrent(epoch, mediaEpoch)) return;
  stopIncomingPreview();
  incomingPreview.paused = true;
  paintIncomingPreview('paused');
}

function attachIncomingPreview(manifest, epoch) {
  unloadIncomingMedia();
  const video = previewNode('live-preview');
  if (!video) { failIncomingPreview(); return; }
  video.muted = true;
  updatePreviewAudio();
  incomingPreview.manifest = manifest;
  const mediaEpoch = incomingPreview.mediaEpoch;
  listenIncomingVideo(video, epoch, mediaEpoch);
  previewMediaWatchdog(epoch, mediaEpoch);
  if (nativeSafariPreview(video)) {
    video.src = manifest;
    playIncomingVideo(video, epoch, mediaEpoch);
    return;
  }
  const Hls = window.Hls;
  if (!Hls?.isSupported()) { failIncomingPreview(); return; }
  const loadPolicy = { default: { maxTimeToFirstByteMs: 8000, maxLoadTimeMs: 10000,
    timeoutRetry: { maxNumRetry: 1, retryDelayMs: 1000, maxRetryDelayMs: 2000 },
    errorRetry: { maxNumRetry: 1, retryDelayMs: 1000, maxRetryDelayMs: 2000 } } };
  const hls = new Hls({ enableWorker: false, lowLatencyMode: false, backBufferLength: 5,
    maxBufferLength: 12, maxMaxBufferLength: 20, maxBufferSize: 12 * 1024 * 1024,
    manifestLoadPolicy: loadPolicy, playlistLoadPolicy: loadPolicy, fragLoadPolicy: loadPolicy,
    xhrSetup: (xhr, url) => {
      if (!validPreviewMediaUrl(url, manifest)) throw new Error('Invalid preview media URL');
      xhr.withCredentials = false; // Same-origin cookies are included; never remote credentials.
    }
  });
  incomingPreview.hls = hls;
  hls.on(Hls.Events.ERROR, (_event, data) => handlePreviewHlsError(data, epoch, mediaEpoch));
  hls.on(Hls.Events.MANIFEST_PARSED, () => playCurrentIncomingVideo(video, epoch, mediaEpoch));
  hls.attachMedia(video);
  hls.loadSource(manifest);
}

function playCurrentIncomingVideo(video, epoch, mediaEpoch) {
  if (previewMediaCurrent(epoch, mediaEpoch)) playIncomingVideo(video, epoch, mediaEpoch);
}

function handlePreviewHlsError(data, epoch, mediaEpoch) {
  const status = data.response?.code || data.networkDetails?.status;
  if (!data.fatal && ![401, 403].includes(status)) return;
  if (previewMediaCurrent(epoch, mediaEpoch)) failIncomingPreview();
}

function toggleIncomingPreview() {
  if (!incomingPreviewAllowed()) return;
  const resume = incomingPreview.paused;
  stopIncomingPreview(); // Also unload native HLS: pause alone does not stop its requests.
  incomingPreview.paused = !resume;
  if (!resume) { paintIncomingPreview('paused'); return; }
  incomingPreview.streamId = '';
  incomingPreview.attempts = 0;
  incomingPreview.terminal = false;
  paintIncomingPreview('loading');
  pollIncomingPreview();
}

function retryIncomingPreview() {
  if (!incomingPreviewAllowed()) return;
  incomingPreview.identity = '';
  syncIncomingPreview();
}

function updatePreviewAudio() {
  const video = previewNode('live-preview');
  if (!video) return;
  const silent = video.muted || video.volume === 0;
  const label = previewNode('preview-audio-status');
  const button = previewNode('preview-mute');
  const slider = previewNode('preview-volume');
  if (label) label.textContent = silent ? 'Preview muted' : 'Preview audio on';
  if (button) button.textContent = silent ? 'Unmute preview' : 'Mute preview';
  if (slider) slider.value = String(Math.round(video.volume * 100));
}

function togglePreviewMute() {
  const video = previewNode('live-preview');
  if (!video || !incomingPreviewAllowed()) return;
  video.muted = !(video.muted || video.volume === 0);
  if (!video.muted && video.volume === 0) video.volume = 0.5;
  updatePreviewAudio();
}

function setPreviewVolume(target) {
  const video = previewNode('live-preview');
  if (!video || !incomingPreviewAllowed()) return;
  video.volume = Math.max(0, Math.min(1, Number(target.value) / 100 || 0));
  video.muted = video.volume === 0;
  updatePreviewAudio();
}

function fullscreenIncomingPreview() {
  if (!incomingPreviewAllowed()) return;
  const frame = previewNode('preview-player');
  frame?.requestFullscreen?.()?.catch?.(() => {});
}

function previewFullscreenAvailable() {
  return typeof previewNode('preview-player')?.requestFullscreen === 'function';
}

function exitIncomingFullscreen() {
  if (document.fullscreenElement !== previewNode('preview-player')) return;
  document.exitFullscreen?.()?.catch?.(() => {});
}

function encoderKeyCardClass(activeKey) {
  return activeKey ? 'key-card-fresh' : '';
}

function encoderDeviceTitle(device) {
  return device ? escapeHtml(device.name) : 'No device selected';
}

function encoderKeyChip(device) {
  if (deviceHasKey(device)) return statusChip(`Stored as ••••${device.ingest_key_last4}`, 'warning');
  return statusChip('Not set yet', 'muted');
}

function encoderKeyCopy(device, activeKey) {
  if (activeKey) return 'This new OBS key is shown one time only.';
  if (deviceHasKey(device)) return `The current OBS key ends in ••••${escapeHtml(device.ingest_key_last4)}.`;
  return 'Generate the reusable OBS key once for this device.';
}

function encoderSecretValue(device, activeKey) {
  if (activeKey) return escapeHtml(activeKey.revealed ? activeKey.streamKey : maskSecret(activeKey.streamKey));
  if (deviceHasKey(device)) return escapeHtml(`Stored key ending ••••${device.ingest_key_last4}`);
  return 'No OBS stream key generated yet';
}

function encoderRevealButton(activeKey) {
  if (!activeKey) return '';
  return `<button class="btn btn-secondary" type="button" data-action="toggle-new-key-visibility">${activeKey.revealed ? 'Hide key' : 'Reveal key'}</button>`;
}

function encoderCopyButton(activeKey) {
  return activeKey ? '<button class="btn btn-secondary" type="button" data-action="copy-new-key">Copy key</button>' : '';
}

function encoderDismissButton(activeKey) {
  return activeKey ? '<button class="btn btn-secondary" type="button" data-action="dismiss-new-key">Dismiss</button>' : '';
}

function encoderRotateLabel(device) {
  if (isBusy(`rotate-device-${device.id}`)) return 'Working…';
  return deviceHasKey(device) ? 'Rotate key' : 'Set up OBS';
}

function encoderRotateDisabled(device, locked) {
  if (device.status !== 'active') return true;
  if (locked) return true;
  return isBusy(`rotate-device-${device.id}`);
}

function encoderRotatedLabel(device) {
  return device.ingest_key_rotated_at ? escapeHtml(formatDateTime(device.ingest_key_rotated_at)) : 'Never';
}

function encoderKeyBody(device, activeKey, locked) {
  if (!device) return '<div class="empty-inline">Pick a paired device to manage its OBS setup.</div>';
  return `
          <p class="section-copy">${encoderKeyCopy(device, activeKey)}
          </p>
          <div class="secret-row">
            <div class="secret-value">${encoderSecretValue(device, activeKey)}</div>
            <div class="panel-actions panel-actions-wrap">
              ${encoderRevealButton(activeKey)}
              ${encoderCopyButton(activeKey)}
              <button class="btn" type="button" data-action="rotate-ingest-key" data-device-id="${escapeHtml(device.id)}" ${encoderRotateDisabled(device, locked) ? 'disabled' : ''}>${encoderRotateLabel(device)}</button>
              ${encoderDismissButton(activeKey)}
            </div>
          </div>
          <details class="portal-details">
            <summary>More setup details</summary>
            <div class="portal-details-body meta-grid meta-grid-2">
              <div class="meta-card">
                <span>Current device state</span>
                <strong>${escapeHtml(titleCase(device.status || 'unknown'))}</strong>
              </div>
              <div class="meta-card">
                <span>Latest key rotation</span>
                <strong>${encoderRotatedLabel(device)}</strong>
              </div>
            </div>
          </details>
        `;
}

function renderEncoderKeyCard(device, activeKey, locked) {
  return `
      <article class="key-card ${encoderKeyCardClass(activeKey)}">
        <div class="section-head section-head-tight">
          <div>
            <p class="field-label">Stream key</p>
            <h3>${encoderDeviceTitle(device)}</h3>
          </div>
          ${encoderKeyChip(device)}
        </div>
        ${encoderKeyBody(device, activeKey, locked)}
      </article>
  `;
}

function encoderDeviceOptions() {
  return (state.setup.devices || []).map((entry) => `
    <option value="${escapeHtml(entry.id)}" ${entry.id === state.selectedDeviceId ? 'selected' : ''}>${escapeHtml(entry.name)}${entry.id === currentStreamDeviceId() ? ' · active session' : ''}</option>
  `).join('');
}

function encoderLatestSession(device) {
  if (!device?.latestSession) return 'No stream session recorded yet.';
  const started = device.latestSession.started_at ? ` · ${formatDateTime(device.latestSession.started_at)}` : '';
  return `${titleCase(device.latestSession.status)}${started}`;
}

function deviceStatusTone(status) {
  if (status === 'active') return 'success';
  if (status === 'pending') return 'warning';
  return 'muted';
}

function encoderDeviceChip(device) {
  if (!device) return statusChip('Waiting', 'muted');
  return statusChip(titleCase(device.status || 'unknown'), deviceStatusTone(device.status));
}

function encoderDeviceSummary(device, latestSession) {
  return escapeHtml(device ? latestSession : 'Pair a device first to unlock OBS setup.');
}

function encoderDeviceSelect(locked, deviceOptions) {
  if (!(state.setup.devices || []).length) return '<div class="empty-inline">Pair a device first to generate a reusable OBS setup.</div>';
  return `
          <label class="select-shell">
            <span class="sr-only">Choose device</span>
            <select id="encoder-device-select" ${locked ? 'disabled' : ''}>${deviceOptions}</select>
          </label>
        `;
}

function activeIngestKey(device) {
  if (!device) return null;
  if (state.ingestCredentials?.deviceId !== device.id) return null;
  return state.ingestCredentials;
}

function renderEncoderPanel() {
  const container = document.getElementById('encoder-panel');
  const device = selectedDevice();
  const locked = isSetupLocked();
  const activeKey = activeIngestKey(device);
  const deviceOptions = encoderDeviceOptions();
  const latestSession = encoderLatestSession(device);

  container.innerHTML = `
    <div class="panel-stack">
      ${renderStatus('encoder')}
      ${sessionLockCopy()}
      <article class="rail-card rail-card-device">
        <div class="rail-row rail-row-between">
          <div>
            <p class="field-label">Selected device</p>
            <h3>${encoderDeviceTitle(device)}</h3>
            <p class="section-copy">${encoderDeviceSummary(device, latestSession)}</p>
          </div>
          ${encoderDeviceChip(device)}
        </div>
        ${encoderDeviceSelect(locked, deviceOptions)}
      </article>
      <article class="rail-card">
        <p class="field-label">RTMP ingest server</p>
        <div class="mono-value">${escapeHtml(state.setup.ingestServer || 'Not configured')}</div>
        <p class="meta-copy">Every OBS device points at the same local Emberstage ingest.</p>
        <div class="panel-actions">
          <button class="btn btn-secondary btn-block" type="button" data-action="copy-ingest-server" ${state.setup.ingestServer ? '' : 'disabled'}>Copy RTMP URL</button>
        </div>
      </article>
      ${renderEncoderKeyCard(device, activeKey, locked)}
      <article class="rail-card rail-card-tip">
        <p class="field-label">Start sequence</p>
        <p class="section-copy">Once OBS starts streaming, Emberstage relays to every enabled destination and approved broadcast automatically.</p>
      </article>
    </div>
  `;
}

function renderProviderTargetRow(target) {
  return renderDestinationCard(target);
}

function destinationNeedsBroadcast(target, destination) {
  if (target.provider !== 'youtube') return false;
  if (destination?.broadcast) return false;
  if (destination?.status === 'setup-required') return true;
  return destination?.detail === 'YouTube broadcast selection or creation is required.';
}

function deliveryStatusAsserted(value) {
  return typeof value === 'string' && Boolean(value.trim()) && value.toLowerCase() !== 'unknown';
}

const DESTINATION_STATUS_RULES = [
  [(target, destination) => destination?.connected === false, () => ({ title: 'Connection needs attention', detail: 'Open Channels to reconnect.', attention: true })],
  [destinationNeedsBroadcast, () => ({ title: 'Choose a broadcast', detail: 'Select or create a broadcast to finish setup.', attention: true })],
  [(target) => !target.selected, () => ({ title: 'Automatic go-live off', detail: 'Automatic go-live is disabled for this destination.' })],
  [
    (target, destination) => deliveryStatusAsserted(destination?.delivery?.broadcastStatus),
    (target, destination) => ({ title: `Broadcast ${titleCase(destination.delivery.broadcastStatus)}`, detail: 'Reported destination broadcast status.' })
  ],
  [
    (target, destination) => deliveryStatusAsserted(destination?.delivery?.relayState),
    (target, destination) => ({ title: `Relay ${titleCase(destination.delivery.relayState)}`, detail: 'Reported destination relay status.' })
  ],
  [
    (target, destination) => deliveryStatusAsserted(destination?.delivery?.streamStatus),
    (target, destination) => ({ title: `Receiving ${titleCase(destination.delivery.streamStatus)}`, detail: 'Reported destination receiving status.' })
  ],
  [
    (target, destination) => destination?.status === 'setup-required',
    (target, destination) => ({ title: 'Setup required', detail: destination.detail || 'Finish destination setup in Channels.' })
  ],
  [
    (target, destination) => destination?.ready === true,
    () => ({ title: 'Destination setup ready', detail: 'Live status is reported separately from setup readiness.' })
  ],
  [
    (target, destination) => destination?.ready === false,
    (target, destination) => ({ title: 'Destination setup incomplete', detail: destination.detail || 'Finish destination setup in Channels.' })
  ]
];

function destinationCardStatus(target, destination) {
  const match = DESTINATION_STATUS_RULES.find(([applies]) => applies(target, destination));
  return match ? match[1](target, destination) : { title: 'Live status unavailable', detail: 'No relay update has been reported.' };
}

function facebookPrivacyNote(target, destination) {
  if (target.provider !== 'facebook') return '';
  if (!/personal profile/i.test(target.name || '')) return '';
  if (/only me|private|friends|public/i.test(destination?.detail || '')) return '';
  return 'Personal Profile broadcasts default to Only Me until Facebook privacy is changed there.';
}

function broadcastSummary(broadcast) {
  if (!broadcast) return '';
  return [broadcast.title, broadcast.privacyStatus && titleCase(broadcast.privacyStatus), broadcast.lifeCycleStatus && titleCase(broadcast.lifeCycleStatus)]
    .filter(Boolean)
    .join(' · ');
}

function destinationTelemetry(destination) {
  return [
    ['Relay', destination?.delivery?.relayState],
    ['Receiving', destination?.delivery?.streamStatus],
    ['Broadcast', destination?.delivery?.broadcastStatus]
  ].filter(([, value]) => deliveryStatusAsserted(value));
}

function renderTelemetryLine(telemetry, target, status) {
  if (!telemetry.length) return '';
  const showSingle = !target.selected || status.attention;
  if (telemetry.length < 2 && !showSingle) return '';
  const text = telemetry.map(([label, value]) => `${label} ${escapeHtml(titleCase(value))}`).join(' · ');
  return `<div class="youtube-card-telemetry">${text}</div>`;
}

function renderFacebookDraftNote(target, destination) {
  const showsDraft = target.provider === 'facebook' && Boolean(destination?.draftTitle);
  return showsDraft ? `<div class="youtube-card-broadcast">Draft title: ${escapeHtml(destination.draftTitle)}</div>` : '';
}

function renderFacebookDetailNote(target, destination, status) {
  const showExtra = target.provider === 'facebook' && Boolean(destination?.detail) && destination.detail !== status.detail;
  return showExtra ? `<div class="youtube-card-broadcast">${escapeHtml(destination.detail)}</div>` : '';
}

function renderDestinationActions(target, broadcast) {
  if (target.provider === 'youtube') {
    const label = broadcast ? 'Edit' : 'Choose broadcast';
    return `<div class="youtube-card-actions"><button class="btn btn-secondary btn-compact" type="button" data-action="open-channel-modal" data-provider="youtube" data-target-id="${escapeHtml(target.id)}">${label}</button></div>`;
  }
  if (target.provider !== 'facebook') return '';
  return `<div class="youtube-card-actions"><button class="btn btn-secondary btn-compact" type="button" data-action="open-channel-modal" data-provider="facebook" data-target-id="${escapeHtml(target.id)}">Edit</button></div>`;
}

function renderDestinationCard(target) {
  const destination = findDestinationById(target.id);
  const status = destinationCardStatus(target, destination);
  const providerName = target.provider === 'youtube' ? 'YouTube' : titleCase(target.provider);
  const mark = providerCardMark(target.provider);
  const broadcast = destination?.broadcast;
  const broadcastDetails = broadcastSummary(broadcast);
  const telemetry = destinationTelemetry(destination);
  const privacyNote = facebookPrivacyNote(target, destination);
  return `
    <article class="destination-toggle-row channel-card youtube-channel-card ${target.selected ? 'destination-toggle-row-selected' : ''}">
      <div class="youtube-card-head">
        <div class="youtube-card-identity">
          ${mark}
          <div class="youtube-card-name"><strong>${escapeHtml(target.name)}</strong><span>${escapeHtml(providerName)}</span></div>
        </div>
        <label class="youtube-card-toggle">
          <span>Auto go-live</span>
          <span class="youtube-card-toggle-hit">
            <input type="checkbox" data-action="toggle-provider-target" data-target-id="${escapeHtml(target.id)}" aria-label="Auto go-live for ${escapeHtml(target.name)}" ${target.selected ? 'checked' : ''} ${isSetupLocked() || isBusy(`toggle-target-${target.id}`) ? 'disabled' : ''}>
            <span class="youtube-card-toggle-track" aria-hidden="true"></span>
          </span>
        </label>
      </div>
      <div class="youtube-card-status ${status.attention ? 'youtube-card-attention' : ''}">
        <strong>${escapeHtml(status.title)}</strong>
        <p>${escapeHtml(status.detail)}</p>
        ${renderTelemetryLine(telemetry, target, status)}
        ${broadcastDetails ? `<div class="youtube-card-broadcast">Selected broadcast: ${escapeHtml(broadcastDetails)}</div>` : ''}
        ${renderFacebookDraftNote(target, destination)}
        ${privacyNote ? `<div class="youtube-card-broadcast">${escapeHtml(privacyNote)}</div>` : ''}
        ${renderFacebookDetailNote(target, destination, status)}
      </div>
      ${target.selected ? '<div class="youtube-card-permission">Automatic go-live enabled for this destination.</div>' : ''}
      ${renderDestinationActions(target, broadcast)}
    </article>
  `;
}

function providerCardMark(provider) {
  const marks = {
    youtube: '<svg class="youtube-card-mark" viewBox="0 0 28 20" fill="none" aria-hidden="true"><rect width="28" height="20" rx="4.5" fill="#FF0000"/><polygon points="11,5.5 19,10 11,14.5" fill="#FFFFFF"/></svg>',
    facebook: '<svg class="youtube-card-mark" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="12" fill="#1877F2"/><path d="M14 24v-10h3l.5-4H14V8c0-1.2.4-2 2-2h2V2.5c-.7-.1-1.8-.2-3-.2-3 0-5 1.8-5 5.2V10H7v4h3v10Z" fill="#fff"/></svg>',
    twitch: '<svg class="youtube-card-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 2 2 6v14h5v3l3-3h4l8-8V2H4Zm16 9-4 4h-4l-3 3v-3H6V4h14v7Z" fill="#9146FF"/><path d="M10 7v5m5-5v5" stroke="#9146FF" stroke-width="2"/></svg>'
  };
  if (Object.hasOwn(marks, provider)) return marks[provider];
  return `<span class="provider-badge" aria-hidden="true">${escapeHtml(provider.slice(0, 1).toUpperCase())}</span>`;
}

const PROVIDER_ICONS = {
  youtube: '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="4" fill="currentColor"/><path d="m10 9 6 3-6 3Z" fill="white"/></svg>',
  twitch: '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M4 2 2 6v14h5v3l3-3h4l8-8V2H4Zm16 9-4 4h-4l-3 3v-3H6V4h14v7Z" fill="currentColor"/><path d="M10 7v5m5-5v5" stroke="currentColor" stroke-width="2"/></svg>',
  facebook: '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M14 22v-9h3l.5-4H14V7c0-1.2.4-2 2-2h2V1.5c-.7-.1-1.8-.2-3-.2-3 0-5 1.8-5 5.2V9H7v4h3v9h4Z" fill="currentColor"/></svg>'
};

function providerCardIcon(provider) {
  if (PROVIDER_ICONS[provider]) return PROVIDER_ICONS[provider];
  return escapeHtml(provider.slice(0, 1).toUpperCase());
}

function providerCardCopy(details, targets) {
  if (!details.connected) return 'Not connected';
  return `${countWithNoun(targets.length, 'destination')} connected`;
}

function providerCardChip(details) {
  if (details.connected) return statusChip('Connected', 'success');
  if (details.connect_available) return '';
  return statusChip('Unavailable', 'muted');
}

function providerCardReason(details) {
  if (details.reason) return details.reason;
  if (details.connected) return '';
  if (details.connect_available) return '';
  return 'OAuth is not configured.';
}

function providerNote(details, status) {
  const reason = providerCardReason(details);
  if (!reason) return '';
  if (reason === status?.message) return '';
  return `<div class="provider-note">${escapeHtml(reason)}</div>`;
}

function providerActionButton(provider, details) {
  const connecting = isBusy(`provider-connect-${provider}`);
  const disconnecting = isBusy(`provider-disconnect-${provider}`);
  if (!details.connected) {
    const disabled = !details.connect_available || isSetupLocked() || connecting;
    return `<button class="btn" type="button" data-action="connect-provider" data-provider="${escapeHtml(provider)}" ${disabled ? 'disabled' : ''}>${connecting ? 'Opening…' : 'Connect'}</button>`;
  }
  const disabled = isSetupLocked() || disconnecting;
  return `<button class="btn btn-secondary" type="button" data-action="disconnect-provider" data-provider="${escapeHtml(provider)}" ${disabled ? 'disabled' : ''}>${disconnecting ? 'Disconnecting…' : 'Disconnect'}</button>`;
}

function providerConnectLink(providerName, details, status) {
  if (details.connected) return '';
  if (!status?.connectUrl) return '';
  return `<a class="btn btn-secondary" href="${escapeHtml(status.connectUrl)}" target="_blank" rel="noopener noreferrer">Continue ${escapeHtml(providerName)} sign-in</a>`;
}

function renderProviderCard(provider) {
  const details = state.providers[provider] || {};
  const targets = state.providerTargets.filter((target) => target.provider === provider);
  const providerName = provider === 'youtube' ? 'YouTube' : titleCase(provider);
  const status = state.ui.statuses[`provider-${provider}`];
  const providerError = status?.message ? `<div class="provider-error">${renderStatus(`provider-${provider}`)}</div>` : '';
  return `
    <article class="provider-surface">
      <div class="provider-card-header">
        <div class="provider-badge provider-badge-${escapeHtml(provider)}" aria-hidden="true">${providerCardIcon(provider)}</div>
        <div class="provider-copy">
          <h3>${escapeHtml(providerName)}</h3>
          <p class="section-copy">${providerCardCopy(details, targets)}</p>
        </div>
        ${providerCardChip(details)}
      </div>
      <div class="panel-actions provider-action-row">
        ${providerActionButton(provider, details)}
      </div>
      ${providerNote(details, status)}
      ${providerError}
      ${providerConnectLink(providerName, details, status)}
    </article>
  `;
}

function customTargetsChip() {
  return statusChip(`${state.customTargets.length} configured`, state.customTargets.length ? 'warning' : 'muted');
}

function customTargetForm() {
  const adding = isBusy('create-custom-target');
  return `
      <details class="portal-details">
        <summary>Add custom RTMP destination</summary>
        <form id="custom-target-form" class="dense-form portal-details-body">
          <div class="field-grid field-grid-3">
            <label class="field-shell">
              <span>Name</span>
              <input class="form-control" type="text" name="name" data-draft-section="customTarget" value="${escapeHtml(state.drafts.customTarget.name)}" placeholder="Sanctuary feed">
            </label>
            <label class="field-shell">
              <span>RTMP URL</span>
              <input class="form-control" type="url" name="stream_url" data-draft-section="customTarget" value="${escapeHtml(state.drafts.customTarget.stream_url)}" placeholder="rtmps://live.example.com/app">
            </label>
            <label class="field-shell">
              <span>Stream key</span>
              <input class="form-control" type="password" name="stream_key" data-draft-section="customTarget" value="${escapeHtml(state.drafts.customTarget.stream_key)}" placeholder="Paste key">
            </label>
          </div>
          <div class="panel-actions">
            <button class="btn" type="submit" ${isSetupLocked() || adding ? 'disabled' : ''}>${adding ? 'Adding…' : 'Add custom RTMP target'}</button>
          </div>
        </form>
      </details>`;
}

function customTargetRow(target) {
  const destination = findDestinationById(target.id);
  const relay = destination?.delivery?.relayState || 'unknown';
  const toggling = isSetupLocked() || isBusy(`toggle-target-${target.id}`);
  const deleting = isSetupLocked() || isBusy(`delete-custom-target-${target.id}`);
  return `
            <div class="destination-board-row">
              <div class="destination-board-main">
                <label class="checkbox-line">
                  <input type="checkbox" data-action="toggle-custom-target" data-target-id="${escapeHtml(target.id)}" ${target.selected ? 'checked' : ''} ${toggling ? 'disabled' : ''}>
                  <span>${escapeHtml(target.name)}</span>
                </label>
                <div class="destination-row-copy">${escapeHtml(destination?.detail || 'Ready to relay through Emberstage.')}</div>
              </div>
              <div class="destination-board-side">
                ${meterPill(`Relay ${titleCase(relay)}`, toneForRelay(relay))}
                <button class="btn btn-secondary btn-compact" type="button" data-action="open-custom-modal" data-target-id="${escapeHtml(target.id)}" ${isSetupLocked() ? 'disabled' : ''}>Edit</button>
                <button class="btn btn-secondary btn-compact" type="button" data-action="delete-custom-target" data-target-id="${escapeHtml(target.id)}" ${deleting ? 'disabled' : ''}>Delete</button>
              </div>
            </div>
          `;
}

function customTargetBoard() {
  if (!state.customTargets.length) return '';
  return state.customTargets.map(customTargetRow).join('');
}

function renderCustomTargets() {
  return `
    <article class="provider-surface provider-surface-wide">
      <div class="section-head section-head-tight">
        <div>
          <h3>Custom destinations</h3>
        </div>
        ${customTargetsChip()}
      </div>
      ${renderStatus('custom-targets')}
      ${customTargetForm()}
      <div class="destination-board compact-board">
        ${customTargetBoard()}
      </div>
    </article>
  `;
}

function destinationPanelBroadcast(destination) {
  if (!destination.broadcast) return '';
  const title = escapeHtml(destination.broadcast.title || 'Untitled');
  const lifecycle = escapeHtml(titleCase(destination.broadcast.lifeCycleStatus || 'ready'));
  return `<div class="destination-broadcast">Broadcast: <strong>${title}</strong> · ${lifecycle}</div>`;
}

function destinationPanelProgress(destination) {
  if (!destination.delivery?.lastProgressAt) return '';
  return `<div class="destination-row-extra">Last relay progress ${escapeHtml(formatRelativeTime(destination.delivery.lastProgressAt))}</div>`;
}

function destinationPanelCopy(destination) {
  if (destination.selected) return 'Automatic go-live enabled for this destination.';
  return 'Disabled, disconnected, or unapproved channels stay out of the auto-go-live path.';
}

function renderDestinationPanel(destination) {
  const relay = destination.delivery?.relayState || 'unknown';
  return `
          <article class="destination-panel ${destination.selected ? 'destination-panel-selected' : ''}">
            <div class="section-head section-head-tight">
              <div>
                <p class="field-label">${escapeHtml(destination.provider || destination.type)}</p>
                <h3>${escapeHtml(destination.name)}</h3>
              </div>
              ${statusChip(destination.selected ? 'Approved' : 'Ignored', destination.selected ? 'success' : 'muted')}
            </div>
            <p class="section-copy">${escapeHtml(destination.detail || 'No extra status available.')}</p>
            <div class="destination-row-extra">${destinationPanelCopy(destination)}</div>
            ${destinationPanelBroadcast(destination)}
            <div class="delivery-pill-set delivery-pill-set-wrap">
              ${meterPill(`Relay ${titleCase(relay)}`, toneForRelay(relay))}
              ${providerReceivingPill(destination)}
              ${providerLivePill(destination)}
            </div>
            ${destinationPanelProgress(destination)}
          </article>
        `;
}

function renderDestinationBoard() {
  const destinations = allDestinations();
  if (!destinations.length) {
    return '<div class="empty-state-inline">No destinations connected yet. Connect a provider or add a custom RTMP target.</div>';
  }
  return `
    <div class="destination-board">
      ${destinations.map(renderDestinationPanel).join('')}
    </div>
  `;
}

function allTargetsSelected() {
  const allTargets = [...state.providerTargets, ...state.customTargets];
  if (!allTargets.length) return false;
  return allTargets.every((item) => item.selected);
}

function hasMetadataTargets() {
  return state.providerTargets.some((t) => t.provider === 'youtube' || t.provider === 'facebook');
}

function channelsPanelSummary(selected, total) {
  if (!total) return 'None connected';
  return `${selected} of ${total} enabled`;
}

function toggleAllLabel(allSelected) {
  if (isBusy('toggle-all-targets')) return 'Updating…';
  return allSelected ? 'Turn all off' : 'Turn all on';
}

function bulkTitlesButton() {
  if (!hasMetadataTargets()) return '';
  return `<button class="btn btn-secondary btn-compact" type="button" data-action="open-bulk-titles-modal" ${isSetupLocked() ? 'disabled' : ''}>Update titles</button>`;
}

function toggleAllButton(total, allSelected) {
  if (!total) return '';
  return `<button class="btn btn-secondary btn-compact" type="button" data-action="toggle-all-targets" ${isSetupLocked() || isBusy('toggle-all-targets') ? 'disabled' : ''}>${toggleAllLabel(allSelected)}</button>`;
}

function channelsHead(total, selected, allSelected, onChannelsPage) {
  return `
      <div class="channels-head">
        <div>
          <h2>Your channels</h2>
          <p>${escapeHtml(channelsPanelSummary(selected, total))}</p>
        </div>
        <div class="channels-head-actions">
          ${bulkTitlesButton()}
          ${toggleAllButton(total, allSelected)}
          <button class="btn btn-secondary btn-compact" type="button" data-channel-management data-action="open-view" data-view="broadcasts" ${onChannelsPage ? 'hidden' : ''}>Manage</button>
        </div>
      </div>`;
}

function channelsTargetList() {
  if (!state.providerTargets.length) return '<div class="empty-state-inline">Connect a channel or add a custom RTMP destination.</div>';
  return state.providerTargets.map((target) => renderProviderTargetRow(target)).join('');
}

function renderChannelsPanel() {
  const panel = document.getElementById('channels-panel');
  if (!panel) return;
  const selected = selectedDestinations().length;
  const total = state.providerTargets.length + state.customTargets.length;
  const allSelected = allTargetsSelected();
  const onChannelsPage = currentViewName() === 'broadcasts';
  panel.innerHTML = `
    <div class="panel-stack channels-panel-shell ${onChannelsPage ? 'is-page' : 'is-rail'}">
      <section class="connected-channels-section">
      ${channelsHead(total, selected, allSelected, onChannelsPage)}
      ${renderStatus('channels')}
      ${sessionLockCopy()}
      <div class="provider-target-list destination-list">
        ${channelsTargetList()}
      </div>
      </section>
      <section class="connections-section">
        <h3>Add streaming channels</h3>
        <div class="provider-surface-grid">
          ${PROVIDERS.map((provider) => renderProviderCard(provider)).join('')}
        </div>
      </section>
      ${renderCustomTargets()}
    </div>
  `;
  placeChannelsPanel(currentViewName());
}

function renderBroadcastList(targetId, broadcasts, selectedId) {
  if (!broadcasts.length) {
    return '<div class="empty-inline">No broadcasts loaded yet for this YouTube channel.</div>';
  }
  return broadcasts.map((broadcast) => `
    <label class="broadcast-row ${broadcast.id === selectedId ? 'broadcast-row-selected' : ''}">
      <div class="broadcast-row-main">
        <input type="radio" name="selected-broadcast" value="${escapeHtml(broadcast.id)}" data-action="pick-broadcast-radio" ${broadcast.id === selectedId ? 'checked' : ''}>
        <div>
          <strong>${escapeHtml(broadcast.title || 'Untitled broadcast')}</strong>
          <div class="destination-row-copy">${escapeHtml(broadcast.description || 'No description')}</div>
          <div class="destination-row-extra">${escapeHtml(titleCase(broadcast.lifeCycleStatus || 'ready'))} · ${escapeHtml(titleCase(broadcast.privacyStatus || 'private'))}${broadcast.scheduledStartTime ? ` · ${escapeHtml(formatDateTime(broadcast.scheduledStartTime))}` : ''}</div>
        </div>
      </div>
      <button class="btn btn-secondary btn-compact" type="button" data-action="select-broadcast" data-target-id="${escapeHtml(targetId)}" data-broadcast-id="${escapeHtml(broadcast.id)}" ${isSetupLocked() || isBusy(`select-broadcast-${targetId}`) ? 'disabled' : ''}>${broadcast.id === selectedId ? 'Selected' : 'Use this'}</button>
    </label>
  `).join('');
}

function renderYoutubeTargetTabs(targets) {
  return `
      <div class="youtube-target-tabs">
        ${targets.map((entry) => {
          const current = getSelectedBroadcastForTarget(entry.id);
          const destination = findDestinationById(entry.id);
          return `
            <button class="youtube-tab ${entry.id === state.selectedYoutubeTargetId ? 'youtube-tab-active' : ''}" type="button" data-action="select-youtube-target" data-target-id="${escapeHtml(entry.id)}">
              <span>${escapeHtml(entry.name)}</span>
              <small>${escapeHtml(current?.title || 'No broadcast selected')}</small>
              ${statusChip(destination?.selected ? 'Auto-go-live approved' : 'Not approved', destination?.selected ? 'success' : 'muted')}
            </button>
          `;
        }).join('')}
      </div>
  `;
}

function renderYoutubeLibraryCard(target, broadcasts, selectedId) {
  return `
        <article class="studio-card">
          <div class="section-head section-head-tight">
            <div>
              <p class="field-label">Broadcast library</p>
              <h3>${escapeHtml(target?.name || 'YouTube')}</h3>
            </div>
            <div class="panel-actions">
              <button class="btn btn-secondary" type="button" data-action="refresh-broadcasts" data-target-id="${escapeHtml(target?.id || '')}" ${!target || isBusy(`load-broadcasts-${target.id}`) ? 'disabled' : ''}>${target && isBusy(`load-broadcasts-${target.id}`) ? 'Loading…' : 'Refresh broadcasts'}</button>
            </div>
          </div>
          ${target ? renderStatus(`broadcast-list-${target.id}`) : ''}
          <div class="broadcast-list">
            ${target ? renderBroadcastList(target.id, broadcasts, selectedId) : ''}
          </div>
        </article>
  `;
}

function renderYoutubeCreateCard(currentBroadcast) {
  const createPending = Boolean(state.youtubeCreateNeedsRefresh[state.selectedYoutubeTargetId] ||
    state.youtubeListRefreshRequired[state.selectedYoutubeTargetId]);
  return `
          <details class="subordinate-shell studio-card" ${currentBroadcast ? '' : 'open'}>
            <summary>
              <div>
                <p class="field-label">Create and bind</p>
                <h3>Create a new YouTube broadcast</h3>
              </div>
              ${statusChip('Optional', 'muted')}
            </summary>
            <div class="subordinate-body panel-stack">
              ${renderStatus('youtube-create')}
              <form id="youtube-create-form" class="dense-form">
                <div class="field-grid field-grid-2">
                  <label class="field-shell">
                    <span>Title</span>
                    <input class="form-control" type="text" name="title" data-draft-section="youtubeCreate" value="${escapeHtml(state.drafts.youtubeCreate.title)}" placeholder="Sunday service">
                  </label>
                  <label class="field-shell">
                    <span>Privacy</span>
                    <select class="form-control" name="privacyStatus" data-draft-section="youtubeCreate">
                      ${YOUTUBE_PRIVACY.map((option) => `<option value="${option.value}" ${state.drafts.youtubeCreate.privacyStatus === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
                    </select>
                  </label>
                </div>
                <label class="field-shell">
                  <span>Description</span>
                  <textarea class="form-control textarea-control" name="description" data-draft-section="youtubeCreate" placeholder="Describe this broadcast">${escapeHtml(state.drafts.youtubeCreate.description)}</textarea>
                </label>
                <div class="field-grid field-grid-3">
                  <label class="field-shell">
                    <span>Scheduled start</span>
                    <input class="form-control" type="datetime-local" name="scheduledStartTime" data-draft-section="youtubeCreate" value="${escapeHtml(state.drafts.youtubeCreate.scheduledStartTime)}">
                  </label>
                  <label class="field-shell">
                    <span>Latency</span>
                    <select class="form-control" name="latencyPreference" data-draft-section="youtubeCreate">
                      ${YOUTUBE_LATENCIES.map((option) => `<option value="${option.value}" ${state.drafts.youtubeCreate.latencyPreference === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
                    </select>
                  </label>
                  <label class="field-shell">
                    <span>Category</span>
                    <input class="form-control" type="text" name="categoryId" data-draft-section="youtubeCreate" value="${escapeHtml(state.drafts.youtubeCreate.categoryId)}" placeholder="29">
                  </label>
                </div>
                <div class="panel-actions">
                  <button class="btn" type="submit" ${isSetupLocked() || isBusy('youtube-create') || createPending ? 'disabled' : ''}>${createPending ? 'Refresh before retrying' : isBusy('youtube-create') ? 'Creating…' : 'Create and bind broadcast'}</button>
                </div>
              </form>
            </div>
          </details>
  `;
}

function renderYoutubeEditSection(target) {
  return `
              <div class="inline-status inline-status-pending auto-live-note">
                <strong>${escapeHtml(target?.name || 'This YouTube channel')}</strong>
                <span>${target?.selected ? ' — Automatic go-live enabled for this destination.' : ' — Automatic go-live is disabled for this destination.'}</span>
              </div>
              <details class="subordinate-shell" open>
                <summary>
                  <div>
                    <p class="field-label">Edit and transition</p>
                    <h3>Broadcast details and controls</h3>
                  </div>
                  ${statusChip('Open', 'warning')}
                </summary>
                <div class="subordinate-body panel-stack">
                  <form id="youtube-update-form" class="dense-form">
                    <div class="field-grid field-grid-2">
                      <label class="field-shell">
                        <span>Title</span>
                        <input class="form-control" type="text" name="title" data-draft-section="youtubeUpdate" value="${escapeHtml(state.drafts.youtubeUpdate.title)}">
                      </label>
                      <label class="field-shell">
                        <span>Privacy</span>
                        <select class="form-control" name="privacyStatus" data-draft-section="youtubeUpdate">
                          ${YOUTUBE_PRIVACY.map((option) => `<option value="${option.value}" ${state.drafts.youtubeUpdate.privacyStatus === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
                        </select>
                      </label>
                    </div>
                    <label class="field-shell">
                      <span>Description</span>
                      <textarea class="form-control textarea-control" name="description" data-draft-section="youtubeUpdate">${escapeHtml(state.drafts.youtubeUpdate.description)}</textarea>
                    </label>
                    <div class="field-grid field-grid-2">
                      <label class="field-shell">
                        <span>Latency</span>
                        <select class="form-control" name="latencyPreference" data-draft-section="youtubeUpdate">
                          ${YOUTUBE_LATENCIES.map((option) => `<option value="${option.value}" ${state.drafts.youtubeUpdate.latencyPreference === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
                        </select>
                      </label>
                      <label class="field-shell">
                        <span>Category</span>
                        <input class="form-control" type="text" name="categoryId" data-draft-section="youtubeUpdate" value="${escapeHtml(state.drafts.youtubeUpdate.categoryId)}">
                      </label>
                    </div>
                    <div class="field-grid field-grid-2 field-grid-tight">
                      <label class="field-shell">
                        <span>Thumbnail</span>
                        <input class="form-control" type="file" accept=".jpg,.jpeg,.png,image/jpeg,image/png" data-action="thumbnail-input" data-target-id="${escapeHtml(target.id)}">
                      </label>
                      <div class="thumbnail-note">Keep it under 2MB here (JPEG or PNG only).</div>
                    </div>
                    <div class="panel-actions panel-actions-wrap">
                      <button class="btn" type="submit" ${isSetupLocked() || isBusy('youtube-update') ? 'disabled' : ''}>${isBusy('youtube-update') ? 'Saving…' : 'Save broadcast details'}</button>
                      <button class="btn btn-secondary" type="button" data-action="upload-thumbnail" data-target-id="${escapeHtml(target.id)}" ${isSetupLocked() || isBusy('youtube-thumbnail') ? 'disabled' : ''}>${isBusy('youtube-thumbnail') ? 'Uploading…' : 'Upload thumbnail'}</button>
                      <button class="btn btn-danger" type="button" data-action="transition-broadcast" data-target-id="${escapeHtml(target.id)}" data-status="complete" ${isBusy('youtube-transition') ? 'disabled' : ''}>End broadcast</button>
                    </div>
                  </form>
                </div>
              </details>
  `;
}

function youtubeCurrentChip(currentBroadcast) {
  if (!currentBroadcast) return statusChip('Select one first', 'muted');
  return statusChip(titleCase(currentBroadcast.lifeCycleStatus || 'ready'), toneForBroadcast(currentBroadcast.lifeCycleStatus));
}

function youtubeCurrentTitle(currentBroadcast) {
  return escapeHtml(currentBroadcast?.title || 'No broadcast selected');
}

function renderYoutubeCurrentCard(target, currentBroadcast) {
  return `
          <article class="studio-card">
            <div class="section-head section-head-tight">
              <div>
                <p class="field-label">Current broadcast</p>
                <h3>${youtubeCurrentTitle(currentBroadcast)}</h3>
              </div>
              ${youtubeCurrentChip(currentBroadcast)}
            </div>
            <p class="section-copy">Select or create a broadcast, check its privacy, and enable automatic go-live for the destination. Permission does not mean the broadcast is ready or live. End broadcast changes only the selected YouTube broadcast, not the incoming stream.</p>
            ${renderStatus('youtube-update')}
            ${currentBroadcast ? renderYoutubeEditSection(target) : '<div class="empty-inline">Select an existing broadcast or create a new one for this channel first.</div>'}
          </article>
  `;
}

function renderYoutubeBulkCard() {
  return `
      <details class="subordinate-shell studio-card">
        <summary>
          <div>
            <p class="field-label">Bulk update</p>
            <h3>Push shared metadata across selected YouTube targets</h3>
          </div>
          ${statusChip(state.bulkResults.length ? `${state.bulkResults.length} results` : 'Optional', state.bulkResults.length ? 'warning' : 'muted')}
        </summary>
        <div class="subordinate-body panel-stack">
          <p class="section-copy">This bulk editor only changes selected YouTube destinations. Other providers stay visible here without joining the YouTube metadata update flow.</p>
          ${renderStatus('youtube-bulk')}
          <form id="youtube-bulk-form" class="dense-form">
            <div class="field-grid field-grid-2">
              <label class="field-shell">
                <span>Shared title</span>
                <input class="form-control" type="text" name="title" data-draft-section="youtubeBulk" value="${escapeHtml(state.drafts.youtubeBulk.title)}" placeholder="Weekend stream">
              </label>
              <label class="field-shell">
                <span>Privacy</span>
                <select class="form-control" name="privacyStatus" data-draft-section="youtubeBulk">
                  ${YOUTUBE_PRIVACY.map((option) => `<option value="${option.value}" ${state.drafts.youtubeBulk.privacyStatus === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
                </select>
              </label>
            </div>
            <label class="field-shell">
              <span>Shared description</span>
              <textarea class="form-control textarea-control" name="description" data-draft-section="youtubeBulk">${escapeHtml(state.drafts.youtubeBulk.description)}</textarea>
            </label>
            <div class="field-grid field-grid-2">
              <label class="field-shell">
                <span>Latency</span>
                <select class="form-control" name="latencyPreference" data-draft-section="youtubeBulk">
                  ${YOUTUBE_LATENCIES.map((option) => `<option value="${option.value}" ${state.drafts.youtubeBulk.latencyPreference === option.value ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
                </select>
              </label>
              <label class="field-shell">
                <span>Category</span>
                <input class="form-control" type="text" name="categoryId" data-draft-section="youtubeBulk" value="${escapeHtml(state.drafts.youtubeBulk.categoryId)}" placeholder="29">
              </label>
            </div>
            <div class="bulk-target-list">
              ${selectedDestinations().length ? selectedDestinations().map((destination) => `
                <label class="bulk-target-row">
                  <input type="checkbox" data-action="toggle-bulk-target" data-target-id="${escapeHtml(destination.id)}" ${destination.provider === 'youtube' && state.drafts.youtubeBulk.targetIds.includes(destination.id) ? 'checked' : ''} ${destination.provider !== 'youtube' || isSetupLocked() ? 'disabled' : ''}>
                  <span>
                    <strong>${escapeHtml(destination.name)}</strong>
                    <small>${escapeHtml(destination.provider === 'youtube' ? 'Included in YouTube bulk updates' : `Visible here, but not included in YouTube bulk updates`)}</small>
                  </span>
                </label>
              `).join('') : '<div class="empty-inline">Turn on at least one destination to include it in bulk updates.</div>'}
            </div>
            <div class="panel-actions">
              <button class="btn" type="submit" ${isSetupLocked() || isBusy('youtube-bulk') ? 'disabled' : ''}>${isBusy('youtube-bulk') ? 'Updating…' : 'Run bulk update'}</button>
            </div>
          </form>
          ${state.bulkResults.length ? `
            <div class="bulk-results">
              ${state.bulkResults.map((result) => `<div class="bulk-result bulk-result-${escapeHtml(result.type)}"><strong>${escapeHtml(result.name)}</strong><span>${escapeHtml(result.message)}</span></div>`).join('')}
            </div>
          ` : ''}
        </div>
      </details>
  `;
}

function youtubeStudioSelection() {
  const target = selectedYoutubeTarget();
  if (!target) return { target: null, broadcasts: [], selectedId: '', currentBroadcast: null };
  return {
    target,
    broadcasts: state.youtubeBroadcasts[target.id] || [],
    selectedId: state.youtubeBroadcastSelections[target.id] || getSelectedBroadcastForTarget(target.id)?.id || '',
    currentBroadcast: selectedYoutubeBroadcast()
  };
}

function youtubeStudioEmptyState() {
  return `
      <div class="panel-stack">
        ${renderStatus('youtube-studio')}
        <div class="empty-state-inline">Connect YouTube to plan a broadcast.</div>
      </div>
    `;
}

function youtubeStudioBody(targets, selection) {
  return `
    <div class="panel-stack">
      ${renderStatus('youtube-studio')}
      ${sessionLockCopy()}
      ${renderYoutubeTargetTabs(targets)}
      <div class="youtube-layout">
      ${renderYoutubeLibraryCard(selection.target, selection.broadcasts, selection.selectedId)}
        <div class="studio-stack">
      ${renderYoutubeCreateCard(selection.currentBroadcast)}
      ${renderYoutubeCurrentCard(selection.target, selection.currentBroadcast)}
        </div>
      </div>
      ${renderYoutubeBulkCard()}
    </div>
  `;
}

function renderYouTubeStudio() {
  const container = document.getElementById('youtube-studio-panel');
  const targets = youtubeTargets();
  const panel = container.closest('.youtube-studio-panel');
  if (panel) panel.hidden = !targets.length;
  if (!targets.length) {
    container.innerHTML = youtubeStudioEmptyState();
    return;
  }
  container.innerHTML = youtubeStudioBody(targets, youtubeStudioSelection());
}

function pairingBlockedReason() {
  const entitlement = getWorkspaceEntitlement();
  const proWithDevices = entitlement.plan === 'pro' && Number(entitlement.maxDevices) > 0;
  if (proWithDevices && entitlement.canStream === true) return '';
  return 'This workspace cannot pair a device on the Free plan.';
}

function deviceRowClass(device, activeDevice) {
  return device.id === activeDevice?.id ? 'device-row-active' : '';
}

function deviceRowMeta(device) {
  const linked = device.linked_at ? `Linked ${escapeHtml(formatDateTime(device.linked_at))}` : 'Awaiting first dock pair';
  const key = deviceHasKey(device) ? `Key ends ••••${escapeHtml(device.ingest_key_last4)}` : 'No OBS key yet';
  return `${linked} · ${key}`;
}

function deviceSelectLabel(device, activeDevice) {
  return device.id === activeDevice?.id ? 'Selected for setup' : 'Use for encoder setup';
}

function deviceRotateLabel(device) {
  return deviceHasKey(device) ? 'Rotate key' : 'Set up key';
}

function deviceRotateDisabledAttr(device) {
  if (device.status !== 'active') return 'disabled';
  if (isSetupLocked()) return 'disabled';
  return isBusy(`rotate-device-${device.id}`) ? 'disabled' : '';
}

function deviceRevokeDisabledAttr(device) {
  if (isSetupLocked()) return 'disabled';
  return isBusy(`revoke-device-${device.id}`) ? 'disabled' : '';
}

function pairingTitle(pairingBlocked) {
  return pairingBlocked ? 'Pairing unavailable' : 'Pairing';
}

function pairingNameDisabledAttr(pairingBlocked) {
  if (isSetupLocked()) return 'disabled';
  return pairingBlocked ? 'disabled' : '';
}

function pairingSubmitDisabledAttr(pairingBlocked) {
  if (isSetupLocked()) return 'disabled';
  if (pairingBlocked) return 'disabled';
  return isBusy('pairing-code') ? 'disabled' : '';
}

function pairingSubmitLabel() {
  return isBusy('pairing-code') ? 'Generating…' : 'Generate code';
}

function pairingLiveCard() {
  if (!state.linkCode) return '';
  return `
            <div class="pairing-live-card">
              <div>
                <p class="field-label">Current pairing code</p>
                <div class="pairing-code mono-value">${escapeHtml(state.linkCode.code)}</div>
                <div class="pairing-timer" id="link-code-timer">Expires ${escapeHtml(formatRelativeTime(state.linkCode.expiresAt))}</div>
              </div>
              <div class="panel-actions">
                <button class="btn btn-secondary" type="button" data-action="copy-link-code">Copy code</button>
              </div>
            </div>
          `;
}

function renderDevicesPanel() {
  const devices = state.setup.devices || [];
  const activeDevice = selectedDevice();
  document.getElementById('devices-panel').innerHTML = `
    <div class="panel-stack devices-panel-layout">
      ${renderStatus('devices')}
      <section class="card panel device-list-card">
        <h3>Paired devices</h3>
        <div class="device-list-shell">
        ${devices.length ? devices.map((device) => `
          <article class="device-row ${deviceRowClass(device, activeDevice)}">
            <div>
              <div class="device-row-title">
                <strong>${escapeHtml(device.name)}</strong>
                ${statusChip(titleCase(device.status || 'unknown'), deviceStatusTone(device.status))}
              </div>
              <div class="destination-row-copy">ID: ${escapeHtml(device.id)}</div>
              <div class="destination-row-extra">${deviceRowMeta(device)}</div>
            </div>
            <div class="panel-actions panel-actions-wrap">
              <button class="btn btn-secondary" type="button" data-action="select-device" data-device-id="${escapeHtml(device.id)}">${deviceSelectLabel(device, activeDevice)}</button>
              <button class="btn btn-secondary" type="button" data-action="rotate-ingest-key" data-device-id="${escapeHtml(device.id)}" ${deviceRotateDisabledAttr(device)}>${deviceRotateLabel(device)}</button>
              <button class="btn btn-danger" type="button" data-action="revoke-device" data-device-id="${escapeHtml(device.id)}" ${deviceRevokeDisabledAttr(device)}>Revoke</button>
            </div>
          </article>
        `).join('') : '<div class="empty-state-inline">No devices paired yet.</div>'}
        </div>
      </section>
    </div>
  `;
}

function subscriptionStatusCopy(entitlement) {
  if (state.billing.summaryError) return state.billing.summaryError;
  if (entitlement.plan !== 'pro') return 'Free local Bible, text, media, camera, and setup tools stay usable even if you cancel paid streaming.';
  if (entitlement.cancelAtPeriodEnd) {
    return `Pro access stays on until ${formatPaidUntil(entitlement.paidUntil)}, then new streams stop while any live stream gets up to two hours to finish.`;
  }
  const until = entitlement.paidUntil ? ` until ${formatPaidUntil(entitlement.paidUntil)}` : '';
  return `Pro access is active${until}.`;
}

function subscriptionLimitSummary(entitlement) {
  if (entitlement.plan === 'pro') return 'One active broadcast workspace at a time, with up to three paired OBS devices and three simultaneous destinations.';
  return 'Free keeps the local operator workflow. Paid is only for the streaming control service.';
}

function subscriptionPaidUntilCopy(entitlement) {
  if (entitlement.cancelAtPeriodEnd) return 'Cancellation is scheduled. Free features and saved config stay intact.';
  if (entitlement.canStream) return 'This workspace can start new streams right now.';
  return 'At paid expiry, new streams stop. Existing streams may finish within two hours.';
}

function subscriptionAccessCopy(manager) {
  if (manager) return 'You can open checkout or manage the subscription for this workspace.';
  return 'Billing actions are read-only for operators. Ask a workspace owner or finance member to manage payment.';
}

function subscriptionModeTone(mode) {
  if (mode === 'live') return 'success';
  if (mode === 'test') return 'warning';
  return 'muted';
}

function subscriptionCheckoutLabel(entitlement, mode) {
  if (isBusy('billing-checkout')) return 'Opening…';
  if (entitlement.plan === 'pro') return 'Pro is active';
  return mode === 'test' ? 'Try test checkout' : 'Upgrade';
}

function subscriptionCheckoutDisabled(canCheckout) {
  return canCheckout && !isBusy('billing-checkout') ? '' : 'disabled';
}

function subscriptionPortalLabel(subscription) {
  if (isBusy('billing-portal')) return 'Opening…';
  return 'Manage subscription';
}

function subscriptionPortalDisabled(canManage) {
  return canManage && !isBusy('billing-portal') ? '' : 'disabled';
}

function subscriptionOperatorNote(manager) {
  if (manager) return '';
  return '<div class="inline-status inline-status-muted">Operators can review usage, expiry, and plan limits here, but only owner or finance roles can open billing actions.</div>';
}

function subscriptionCheckoutNote(mode) {
  if (isCheckoutAvailable()) return '';
  const tone = mode === 'unconfigured' ? 'warning' : 'muted';
  return `<div class="inline-status inline-status-${tone}">${escapeHtml(billingCheckoutReason())}</div>`;
}

function subscriptionPlanLabel(entitlement, pro, free) {
  return entitlement.plan === 'pro' ? pro : free;
}

function subscriptionPlanValue(entitlement, plan, key) {
  if (entitlement.plan === 'pro') return escapeHtml(plan[key]);
  return escapeHtml(entitlement[key]);
}

function subscriptionStatusChip(subscription, entitlement) {
  if (!subscription.status) return '';
  if (subscription.status === 'none') return '';
  return statusChip(titleCase(subscription.status), entitlement.plan === 'pro' ? 'success' : 'warning');
}

function subscriptionHero(view) {
  const { ws, entitlement, plan, statusCopy, mode, modeTone, subscription } = view;
  return `
      <section class="subscription-hero ${entitlement.plan === 'pro' ? 'subscription-hero-pro' : ''}">
        <div>
          <p class="field-label">Workspace billing</p>
          <h3>${escapeHtml(ws.name)}</h3>
          <p class="section-copy">${escapeHtml(statusCopy)}</p>
          <div class="billing-pill-row">
            ${statusChip(entitlement.plan === 'pro' ? 'Emberstage Pro' : 'Free local core', entitlement.plan === 'pro' ? 'success' : 'muted')}
            ${subscriptionStatusChip(subscription, entitlement)}
          </div>
        </div>
        <div class="subscription-price-panel ${entitlement.plan === 'pro' ? '' : 'is-free'}">
          <span class="subscription-price-kicker">Current plan</span>
          <strong class="subscription-price">${escapeHtml(entitlement.plan === 'pro' ? formatPlanPrice(plan) : 'Free')}</strong>
          <span class="subscription-price-note">${escapeHtml(entitlement.plan === 'pro' ? 'Per workspace' : 'Pairing and paid destinations are not included.')}</span>
        </div>
      </section>`;
}

function subscriptionMetrics(entitlement, plan) {
  return `
      <div class="metric-strip metric-strip-3">
        <article class="metric-tile"><span>${subscriptionPlanLabel(entitlement, 'Paired devices', 'Devices on this plan')}</span><strong>${subscriptionPlanValue(entitlement, plan, 'maxDevices')}</strong></article>
        <article class="metric-tile"><span>${subscriptionPlanLabel(entitlement, 'Destinations', 'Destinations on this plan')}</span><strong>${subscriptionPlanValue(entitlement, plan, 'maxDestinations')}</strong></article>
        <article class="metric-tile"><span>${subscriptionPlanLabel(entitlement, 'Active broadcasts', 'Active broadcasts on this plan')}</span><strong>${subscriptionPlanValue(entitlement, plan, 'maxActiveBroadcasts')}</strong></article>
      </div>`;
}

function subscriptionCards(entitlement, limitSummary, manager) {
  const paidUntil = escapeHtml(entitlement.paidUntil ? formatPaidUntil(entitlement.paidUntil) : 'No paid period recorded');
  return `
      <div class="billing-card-grid">
        <article class="billing-card billing-card-accent">
          <p class="field-label">What paid covers</p>
          <h3>Streaming control service</h3>
          <p class="section-copy">${escapeHtml(limitSummary)}</p>
          <p class="billing-mini-note">Automatic approved destination go-live follows OBS start. Platform permissions and server configuration still decide what each provider allows.</p>
        </article>
        <article class="billing-card">
          <p class="field-label">Paid until</p>
          <h3>${paidUntil}</h3>
          <p class="section-copy">${escapeHtml(subscriptionPaidUntilCopy(entitlement))}</p>
        </article>
        <article class="billing-card">
          <p class="field-label">Your access</p>
          <h3>${escapeHtml(roleLabel(state.activeWorkspaceRole))}</h3>
          <p class="section-copy">${escapeHtml(subscriptionAccessCopy(manager))}</p>
        </article>
      </div>`;
}

const MEMBER_ROLES = ['owner', 'operator', 'finance'];
const MEMBER_ROLE_LABELS = { owner: 'Owner', operator: 'Operator', finance: 'Finance' };
const MEMBER_ROLE_HINTS = {
  owner: 'Manages members, billing, devices and streams.',
  operator: 'Manages devices and streams. Members and billing stay read-only.',
  finance: 'Manages billing. Members and devices stay read-only.'
};

function memberRole(role) {
  const value = String(role || '').toLowerCase();
  return MEMBER_ROLES.includes(value) ? value : 'operator';
}

function memberRoleLabel(role) {
  return MEMBER_ROLE_LABELS[memberRole(role)];
}

function canManageMembers() {
  return String(state.activeWorkspaceRole || '').toLowerCase() === 'owner';
}

function workspaceMembers() {
  return Array.isArray(state.workspaceMembers) ? state.workspaceMembers : [];
}

function workspaceInvitations() {
  return Array.isArray(state.workspaceInvitations) ? state.workspaceInvitations : [];
}

function applyWorkspaceMembers(membersResult, invitationsResult) {
  state.workspaceMembers = Array.isArray(membersResult?.members) ? membersResult.members : [];
  const invitations = invitationsResult?.invitations ?? invitationsResult;
  state.workspaceInvitations = Array.isArray(invitations) ? invitations : [];
}

function memberInitials(email) {
  const value = String(email || '').trim();
  return value ? value.slice(0, 2).toUpperCase() : '--';
}

function invitationExpiryCopy(invitation) {
  const at = Date.parse(invitation.expiresAt || invitation.expires_at || '');
  if (!Number.isFinite(at)) return 'Expiry date unavailable.';
  const days = Math.ceil((at - Date.now()) / 86_400_000);
  if (days <= 0) return 'Expired.';
  if (days > 14) return `Expires on ${new Date(at).toISOString().slice(0, 10)}.`;
  return days === 1 ? 'Expires in 1 day.' : `Expires in ${days} days.`;
}

function memberRow(member) {
  const role = memberRole(member.role);
  const blocked = !canManageMembers() || role === 'owner';
  return `
    <div class="member-row">
      <span class="member-avatar" aria-hidden="true">${escapeHtml(memberInitials(member.email))}</span>
      <span class="member-identity">
        <strong>${escapeHtml(member.email || 'Member')}</strong>
        <span class="role-chip role-${role}">${memberRoleLabel(role)}</span>
        ${role === 'owner' ? '<span class="member-meta">The workspace owner cannot be removed.</span>' : ''}
      </span>
      <span class="member-actions">
        <button class="btn btn-secondary btn-small" type="button" data-action="member-change-role" data-member-id="${escapeHtml(member.member_id || '')}" ${blocked ? 'disabled' : ''}>Change role</button>
        <button class="btn btn-secondary btn-small" type="button" data-action="member-remove" data-member-id="${escapeHtml(member.member_id || '')}" ${blocked ? 'disabled' : ''}>Remove</button>
      </span>
    </div>`;
}

function invitationRow(invitation) {
  const role = memberRole(invitation.role);
  return `
    <div class="member-row">
      <span class="member-avatar" aria-hidden="true">@</span>
      <span class="member-identity">
        <strong>${escapeHtml(invitation.email || '')}</strong>
        <span class="role-chip role-${role}">${memberRoleLabel(role)}</span>
        <span class="member-meta">${escapeHtml(invitationExpiryCopy(invitation))}</span>
      </span>
      <span class="member-actions">
        <button class="btn btn-secondary btn-small" type="button" data-action="invitation-cancel" data-invitation-id="${escapeHtml(invitation.id || '')}" ${canManageMembers() ? '' : 'disabled'}>Cancel invitation</button>
      </span>
    </div>`;
}

function renderMembersPanel() {
  const host = document.getElementById('members-panel');
  if (!host) return;
  const members = workspaceMembers();
  const invitations = workspaceInvitations();
  const manage = canManageMembers();
  host.innerHTML = `
    <div class="panel-stack members-stack">
      <div class="section-head section-head-tight">
        <div>
          <p class="field-label">Workspace</p>
          <h3 id="members-panel-title">Members</h3>
          <p class="section-copy">People who can access this workspace. Roles control what each person can change.</p>
        </div>
        <button class="btn" type="button" data-action="invite-member" ${manage ? '' : 'disabled'}>Invite member</button>
      </div>
      ${renderStatus('members')}
      <p class="member-rule">Owners manage members and billing. Operators manage devices and streams. Finance manages billing only.</p>
      <div class="member-list">
        <div class="member-list-head"><span>Active members</span><span>${members.length}</span></div>
        ${members.length ? members.map(memberRow).join('') : '<p class="section-copy">No members yet.</p>'}
      </div>
      <div class="member-list">
        <div class="member-list-head"><span>Pending invitations</span><span>${invitations.length}</span></div>
        ${invitations.length ? invitations.map(invitationRow).join('') : '<p class="section-copy">No pending invitations.</p>'}
      </div>
    </div>`;
}

function openInviteMemberModal() {
  if (!canManageMembers()) return;
  openPortalFormModal('Invite a member', 'Workspace access', `
    <p class="section-copy">They will receive an email invitation. The invitation expires after seven days.</p>
    <label class="field-label" for="invite-email">Email address</label>
    <input class="form-control" id="invite-email" type="email" autocomplete="off" placeholder="name@example.invalid">
    <label class="field-label" for="invite-role">Workspace role</label>
    <select class="form-control" id="invite-role">
      <option value="operator" selected>Operator</option>
      <option value="finance">Finance</option>
      <option value="owner">Owner</option>
    </select>
    <p class="member-rule" id="invite-role-hint">${escapeHtml(MEMBER_ROLE_HINTS.operator)}</p>
    <div class="panel-actions panel-actions-wrap">
      <button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
      <button class="btn" type="button" data-modal-action="invite-submit">Send invitation</button>
    </div>
  `, '#invite-email');
}

function openMemberRoleModal(button) {
  const memberId = button.dataset.memberId;
  const row = workspaceMembers().find((member) => member.member_id === memberId);
  if (!row || !canManageMembers()) return;
  const options = MEMBER_ROLES.filter((role) => role !== 'owner')
    .map((role) => `<option value="${role}" ${memberRole(row.role) === role ? 'selected' : ''}>${MEMBER_ROLE_LABELS[role]}</option>`)
    .join('');
  openPortalFormModal('Change role', 'Workspace access', `
    <p class="section-copy">${escapeHtml(row.email || 'Member')}</p>
    <label class="field-label" for="member-role">Workspace role</label>
    <select class="form-control" id="member-role">${options}</select>
    <p class="member-rule" id="member-role-hint">${escapeHtml(MEMBER_ROLE_HINTS[memberRole(row.role)])}</p>
    <div class="panel-actions panel-actions-wrap">
      <button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
      <button class="btn" type="button" data-modal-action="member-role-submit" data-member-id="${escapeHtml(memberId)}">Save role</button>
    </div>
  `, '#member-role');
}

function updateMemberRoleHint(select) {
  const hint = document.getElementById(`${select.id}-hint`);
  const message = MEMBER_ROLE_HINTS[memberRole(select.value)];
  if (hint && message) hint.textContent = message;
}

function confirmMemberRemoval(button) {
  const memberId = button.dataset.memberId;
  const row = workspaceMembers().find((member) => member.member_id === memberId);
  if (!row || !canManageMembers()) return;
  openPortalFormModal('Remove member', 'Workspace access', `
    <p class="section-copy">${escapeHtml(row.email || 'Member')} will lose access to this workspace. Their account is not deleted.</p>
    <div class="panel-actions panel-actions-wrap">
      <button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
      <button class="btn" type="button" data-modal-action="member-remove-confirm" data-member-id="${escapeHtml(memberId)}">Remove member</button>
    </div>
  `, '[data-modal-action="member-remove-confirm"]');
}

async function submitInviteMember() {
  const email = String(document.getElementById('invite-email')?.value || '').trim();
  const role = memberRole(document.getElementById('invite-role')?.value);
  if (!email) { setStatus('members', 'error', 'Enter an email address.'); renderMembersPanel(); return; }
  await runMemberAction(`/api/workspaces/${state.activeWorkspaceId}/invitations`, { email, role }, 'Invitation sent.');
}

async function submitMemberRole(button) {
  const memberId = button.dataset.memberId;
  const role = memberRole(document.getElementById('member-role')?.value);
  await runMemberAction(`/api/workspaces/${state.activeWorkspaceId}/members/${encodeURIComponent(memberId)}/role`,
    { role }, 'Role updated.');
}

async function confirmMemberRemove(button) {
  const memberId = button.dataset.memberId;
  await runMemberAction(`/api/workspaces/${state.activeWorkspaceId}/members/${encodeURIComponent(memberId)}/remove`,
    {}, 'Member removed.');
}

async function cancelInvitation(button) {
  const invitationId = button.dataset.invitationId;
  if (!invitationId) return;
  await runMemberAction(`/api/workspaces/${state.activeWorkspaceId}/invitations/${encodeURIComponent(invitationId)}/cancel`,
    {}, 'Invitation cancelled.', false);
}

async function runMemberAction(path, body, successMessage, close = true) {
  try {
    await apiCall('POST', path, body);
    if (close) closeModal(false);
    setStatus('members', 'success', successMessage);
    await fetchWorkspaceData({ silent: true }, state.activeWorkspaceId);
  } catch (error) {
    if (close) closeModal(false);
    setStatus('members', 'error', apiErrorMessage(error));
    renderMembersPanel();
  }
}

function pendingInvitationId() {
  const match = /^#invite=([0-9a-zA-Z_-]{1,128})$/.exec(window.location.hash || '');
  return match ? match[1] : '';
}

function clearInvitationHash() {
  history.replaceState(null, '', window.location.pathname + (window.location.search || '') + '#workspace');
}

function renderInvitationPanel() {
  const host = document.getElementById('invitation-accept-panel');
  if (!host) return;
  const invitationId = pendingInvitationId();
  if (!invitationId || !state.user) { host.hidden = true; host.innerHTML = ''; return; }
  host.hidden = false;
  host.innerHTML = `
    <div class="invitation-card">
      <p class="field-label">Invitation</p>
      <h3>Join this workspace</h3>
      <p class="section-copy">An invitation link was used. Accepting adds this workspace to your account. You can leave at any time.</p>
      <p class="member-rule">Invitations can only be accepted by the address they were sent to.</p>
      <div class="panel-actions panel-actions-wrap">
        <button class="btn" type="button" data-action="invitation-accept" data-invitation-id="${escapeHtml(invitationId)}">Accept invitation</button>
        <button class="btn btn-secondary" type="button" data-action="invitation-decline">Decline</button>
      </div>
    </div>`;
}

async function acceptPendingInvitation(button) {
  const invitationId = button?.dataset?.invitationId || pendingInvitationId();
  if (!invitationId || !state.user) return;
  try {
    await apiCall('POST', `/api/auth/invitations/${encodeURIComponent(invitationId)}/accept`, {});
    clearInvitationHash();
    setStatus('members', 'success', 'Invitation accepted.');
    await fetchWorkspaceData({ silent: true }, state.activeWorkspaceId);
    renderInvitationPanel();
    setActiveView('workspace');
  } catch (error) {
    setStatus('members', 'error', apiErrorMessage(error));
    renderMembersPanel();
  }
}

function declinePendingInvitation() {
  clearInvitationHash();
  renderInvitationPanel();
}

function renderSubscriptionPanel() {
  const ws = state.activeWorkspace;
  if (!ws) return;
  const plan = getWorkspacePlan();
  const entitlement = getWorkspaceEntitlement();
  const subscription = getWorkspaceSubscription();
  const mode = currentBillingMode();
  const manager = isBillingManager();
  const stickyNotice = consumeBillingStickyNotice();
  if (stickyNotice) setStatus('billing', stickyNotice.type, stickyNotice.message);
  const statusCopy = subscriptionStatusCopy(entitlement);
  const modeTone = subscriptionModeTone(mode);
  const canCheckout = manager && isCheckoutAvailable() && entitlement.plan !== 'pro';
  const canManage = manager && Boolean(subscription.manageAvailable);
  const limitSummary = subscriptionLimitSummary(entitlement);
  document.getElementById('subscription-panel').innerHTML = `
    <div class="panel-stack subscription-stack">
      ${renderStatus('billing')}
      ${renderBillingReturnNotice()}
      ${subscriptionHero({ ws, entitlement, plan, statusCopy, mode, modeTone, subscription })}
      ${subscriptionMetrics(entitlement, plan)}
      ${subscriptionCards(entitlement, limitSummary, manager)}
      <div class="billing-detail-list">
        <div class="billing-detail-row"><span>Cancel anytime</span><strong>${escapeHtml(entitlement.plan === 'pro' ? 'Yes. Paid access runs until period end.' : 'Upgrade only when you need streaming control.')}</strong></div>
        <div class="billing-detail-row"><span>Relay hosting</span><strong>Requires a configured relay; unlimited bandwidth is not included.</strong></div>
      </div>
      <div class="panel-actions panel-actions-wrap">
        <button class="btn" type="button" data-action="billing-checkout" ${subscriptionCheckoutDisabled(canCheckout)}>${subscriptionCheckoutLabel(entitlement, mode)}</button>
        <button class="btn btn-secondary" type="button" data-action="billing-portal" ${subscriptionPortalDisabled(canManage)}>${subscriptionPortalLabel(subscription)}</button>
      </div>
      ${subscriptionOperatorNote(manager)}
      ${subscriptionCheckoutNote(mode)}
    </div>
  `;
}

function renderApp() {
  renderCommandStage();
  renderInvitationPanel();
  renderMembersPanel();
  renderEncoderPanel();
  renderChannelsPanel();
  renderYouTubeStudio();
  renderDevicesPanel();
  renderSubscriptionPanel();
}

function startLinkCodeCountdown(expiresAt) {
  if (state.linkCodeTimerInterval) clearInterval(state.linkCodeTimerInterval);
  const tick = () => {
    const el = document.getElementById('link-code-timer');
    if (!el || !state.linkCode?.expiresAt) return;
    const diff = new Date(state.linkCode.expiresAt).getTime() - Date.now();
    if (diff <= 0) {
      el.textContent = 'Expired. Generate a fresh code.';
      el.style.color = 'var(--color-danger)';
      clearInterval(state.linkCodeTimerInterval);
      state.linkCodeTimerInterval = null;
      return;
    }
    const minutes = Math.floor(diff / 60000);
    const seconds = Math.floor((diff % 60000) / 1000);
    el.textContent = `Expires in ${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    el.style.color = 'var(--text-muted)';
  };
  tick();
  state.linkCodeTimerInterval = setInterval(tick, 1000);
}

function modalBackdrop() {
  return document.getElementById('portal-modal');
}

function modalContent() {
  return document.getElementById('portal-modal-content');
}

function closeModal(result = false) {
  if (state.bulkDetails) state.bulkDetails.chooserTargetId = '';
  const backdrop = modalBackdrop();
  backdrop.style.display = 'none';
  backdrop.setAttribute('aria-hidden', 'true');
  modalContent().innerHTML = '';
  const resolver = state.ui.modal.resolver;
  const restoreFocusTo = state.ui.modal.restoreFocusTo;
  state.ui.modal.open = false;
  state.ui.modal.resolver = null;
  state.ui.modal.restoreFocusTo = null;
  state.ui.modal.card = null;
  if (restoreFocusTo && typeof restoreFocusTo.focus === 'function') restoreFocusTo.focus();
  if (resolver) resolver(result);
}

function portalModalFocus(value) {
  if (typeof value === 'string') return { selector: value, descriptionId: '' };
  return value || {};
}

function preparePortalFormModal(card, descriptionId) {
  if (!card) return;
  card.classList?.remove('bulk-details-dialog');
  if (descriptionId) card.setAttribute('aria-describedby', descriptionId);
  else card.removeAttribute?.('aria-describedby');
}

function openPortalFormModal(title, kicker, bodyHtml, focusSelector) {
  const focus = portalModalFocus(focusSelector);
  const active = document.activeElement;
  const backdrop = modalBackdrop();
  const content = modalContent();
  content.innerHTML = `
    <div class="modal-stack">
      <div>
        <p class="field-label">${escapeHtml(kicker)}</p>
        <h2 id="portal-modal-title">${escapeHtml(title)}</h2>
      </div>
      ${bodyHtml}
    </div>
  `;
  backdrop.style.display = 'flex';
  backdrop.setAttribute('aria-hidden', 'false');
  state.ui.modal.open = true;
  state.ui.modal.restoreFocusTo = active;
  state.ui.modal.card = backdrop.querySelector('.modal-card');
  preparePortalFormModal(state.ui.modal.card, focus.descriptionId);
  const first = (focus.selector && content.querySelector(focus.selector)) || content.querySelector(FOCUSABLE_SELECTOR);
  if (first) first.focus();
}

function updatePortalFormModal(title, kicker, bodyHtml, focusSelector) {
  const restoreFocusTo = state.ui.modal.restoreFocusTo;
  openPortalFormModal(title, kicker, bodyHtml, focusSelector);
  state.ui.modal.restoreFocusTo = restoreFocusTo;
}

function youtubeModalCreateMode(mode, broadcasts, current) {
  if (mode === 'create') return true;
  if (mode === 'select') return false;
  return !broadcasts.length && !current;
}

function channelModalTabs(target, createMode) {
  const loadingBroadcasts = isBusy(`load-broadcasts-${target.id}`);
  return `
    <div class="channel-modal-tabs">
      <button class="btn ${createMode ? 'btn-secondary' : ''} btn-compact" type="button" data-action="modal-yt-mode" data-mode="select" data-target-id="${escapeHtml(target.id)}">Choose existing</button>
      <button class="btn ${createMode ? '' : 'btn-secondary'} btn-compact" type="button" data-action="modal-yt-mode" data-mode="create" data-target-id="${escapeHtml(target.id)}">Create new broadcast</button>
      <button class="btn btn-secondary btn-compact" type="button" data-action="modal-refresh-broadcasts" data-target-id="${escapeHtml(target.id)}" ${loadingBroadcasts ? 'disabled' : ''}>${loadingBroadcasts ? 'Loading…' : 'Refresh'}</button>
    </div>
  `;
}

function channelModalDraft(targetId, mode, defaults) {
  const saved = state.youtubeModalDrafts[targetId];
  return saved?.mode === mode ? { ...defaults, ...saved.values } : defaults;
}

function youtubeModalForm(formOrField) {
  if (String(formOrField?.id || '').startsWith('modal-youtube-')) return formOrField;
  return formOrField?.closest?.('form');
}

function youtubeModalFormMode(form) {
  return ({
    'modal-youtube-create-form': 'create',
    'modal-youtube-update-form': 'update',
    'modal-youtube-select-form': 'select'
  })[form?.id] || '';
}

function youtubeModalFormValues(form) {
  const values = {};
  for (const field of Array.from(form.elements || [])) {
    if (!field.name || field.type === 'file') continue;
    values[field.name] = field.value;
  }
  return values;
}

function saveYoutubeModalDraft(formOrField) {
  const form = youtubeModalForm(formOrField);
  const targetId = form?.dataset?.targetId;
  const mode = youtubeModalFormMode(form);
  if (!targetId || !mode) return;
  const values = youtubeModalFormValues(form);
  state.youtubeModalDrafts[targetId] = { mode, values };
}

function channelModalPrivacyOptions(selected = 'private') {
  return YOUTUBE_PRIVACY.map((o) => `<option value="${o.value}" ${selected === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
}

function channelModalLatencyOptions(selected = 'normal') {
  return YOUTUBE_LATENCIES.map((o) => `<option value="${o.value}" ${selected === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
}

function channelModalCreateForm(target) {
  const creating = isBusy('youtube-create');
  const needsRefresh = Boolean(state.youtubeCreateNeedsRefresh[target.id] || state.youtubeListRefreshRequired[target.id]);
  const draft = channelModalDraft(target.id, 'create', state.drafts.youtubeCreate);
  return `
      <form id="modal-youtube-create-form" class="channel-modal-form" data-target-id="${escapeHtml(target.id)}">
        <label class="field-shell">
          <span>Title</span>
          <input class="form-control" type="text" name="title" maxlength="100" required value="${escapeHtml(draft.title || '')}" placeholder="Sunday service">
        </label>
        <label class="field-shell">
          <span>Description</span>
          <textarea class="form-control" name="description" rows="3" maxlength="5000">${escapeHtml(draft.description || '')}</textarea>
        </label>
        <div class="field-grid field-grid-2">
          <label class="field-shell">
            <span>Privacy</span>
            <select class="form-control" name="privacyStatus">
              ${channelModalPrivacyOptions(draft.privacyStatus || 'private')}
            </select>
          </label>
          <label class="field-shell">
            <span>Latency</span>
            <select class="form-control" name="latencyPreference">
              ${channelModalLatencyOptions(draft.latencyPreference || 'normal')}
            </select>
          </label>
        </div>
        <div class="panel-actions panel-actions-wrap">
          <button class="btn" type="submit" ${isSetupLocked() || creating || needsRefresh ? 'disabled' : ''}>${needsRefresh ? 'Refresh before retrying' : creating ? 'Creating…' : 'Create & select'}</button>
          <button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
        </div>
      </form>
    `;
}

function channelModalBroadcastOptions(broadcasts, selectedId) {
  return broadcasts.map((b) => `<option value="${escapeHtml(b.id)}" ${b.id === selectedId ? 'selected' : ''}>${escapeHtml(b.title || 'Untitled')} (${escapeHtml(titleCase(b.privacyStatus || 'private'))})</option>`).join('');
}

function channelModalSelectForm(target, broadcasts, selectedId) {
  const saving = isBusy(`select-broadcast-${target.id}`);
  const draft = channelModalDraft(target.id, 'select', { broadcastId: selectedId });
  return `
      <form id="modal-youtube-select-form" class="channel-modal-form" data-target-id="${escapeHtml(target.id)}">
        <label class="field-shell">
          <span>Broadcast</span>
          <select class="form-control" name="broadcastId" ${isSetupLocked() ? 'disabled' : ''}>
            <option value="">Choose a broadcast…</option>
            ${channelModalBroadcastOptions(broadcasts, draft.broadcastId || selectedId)}
          </select>
        </label>
        <div class="panel-actions panel-actions-wrap">
          <button class="btn" type="submit" ${isSetupLocked() || !broadcasts.length || saving ? 'disabled' : ''}>${saving ? 'Saving…' : 'Use selected broadcast'}</button>
          <button class="btn btn-secondary" type="button" data-modal-action="cancel">Close</button>
        </div>
      </form>`;
}

function channelModalUpdateOptions(current) {
  const privacy = (current.privacyStatus || 'private').toLowerCase();
  const latency = (current.latencyPreference || 'normal').toLowerCase();
  return {
    privacy: YOUTUBE_PRIVACY.map((o) => `<option value="${o.value}" ${privacy === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join(''),
    latency: YOUTUBE_LATENCIES.map((o) => `<option value="${o.value}" ${latency === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')
  };
}

function channelModalUpdateForm(target, current) {
  const draft = channelModalDraft(target.id, 'update', current);
  const options = channelModalUpdateOptions(draft);
  const saving = isBusy('youtube-update');
  return `
        <form id="modal-youtube-update-form" class="channel-modal-form channel-modal-section-sep" data-target-id="${escapeHtml(target.id)}">
          <p class="field-label">Selected broadcast details</p>
          <label class="field-shell">
            <span>Title</span>
            <input class="form-control" type="text" name="title" maxlength="100" required value="${escapeHtml(draft.title || '')}">
          </label>
          <label class="field-shell">
            <span>Description</span>
            <textarea class="form-control" name="description" rows="3" maxlength="5000">${escapeHtml(draft.description || '')}</textarea>
          </label>
          <div class="field-grid field-grid-2">
            <label class="field-shell">
              <span>Privacy</span>
              <select class="form-control" name="privacyStatus">
                ${options.privacy}
              </select>
            </label>
            <label class="field-shell">
              <span>Latency</span>
              <select class="form-control" name="latencyPreference">
                ${options.latency}
              </select>
            </label>
          </div>
          <div class="panel-actions panel-actions-wrap">
            <button class="btn" type="submit" ${isSetupLocked() || saving ? 'disabled' : ''}>${saving ? 'Saving…' : 'Save details'}</button>
          </div>
        </form>
      `;
}

function channelModalSelectBody(target, broadcasts, selectedId, current) {
  const updateForm = current ? channelModalUpdateForm(target, current) : '';
  return `
      ${channelModalSelectForm(target, broadcasts, selectedId)}
      ${updateForm}
    `;
}

function renderYoutubeChannelModalBody(target, mode = 'select') {
  const destination = findDestinationById(target.id);
  const broadcasts = state.youtubeBroadcasts[target.id] || [];
  const selectedId = state.youtubeBroadcastSelections[target.id] || destination?.broadcast?.id || '';
  const current = broadcasts.find((b) => b.id === selectedId) || destination?.broadcast || null;
  const createMode = youtubeModalCreateMode(mode, broadcasts, current);
  const body = createMode ? channelModalCreateForm(target) : channelModalSelectBody(target, broadcasts, selectedId, current);
  return `
    ${channelModalStatusMarkup(target.id)}
    ${sessionLockCopy()}
    ${channelModalTabs(target, createMode)}
    ${body}
  `;
}

function channelModalStatusMarkup(targetId) {
  const status = state.ui.statuses[`channel-modal-${targetId}`];
  if (!status?.message) return '<div id="channel-modal-status" hidden></div>';
  const role = status.type === 'danger' ? 'alert' : 'status';
  return `<div id="channel-modal-status" class="inline-status inline-status-${escapeHtml(status.type)}" role="${role}">${escapeHtml(status.message)}</div>`;
}

function setChannelModalStatus(targetId, type, message) {
  const key = `channel-modal-${targetId}`;
  setStatus(key, type, message);
  const host = modalContent()?.querySelector('#channel-modal-status');
  if (!host) return;
  host.className = `inline-status inline-status-${type}`;
  host.setAttribute('role', type === 'danger' ? 'alert' : 'status');
  host.textContent = String(message || '');
  host.hidden = !message;
}

function clearChannelModalStatus(targetId) {
  clearStatus(`channel-modal-${targetId}`);
  const host = modalContent()?.querySelector('#channel-modal-status');
  if (host) { host.textContent = ''; host.hidden = true; }
}

function youtubeWriteFailure(action, error) {
  const definite = [400, 401, 403, 404, 409, 422].includes(Number(error?.status));
  if (!definite) return { status: 'unknown', type: 'warning', message: action === 'create'
    ? 'The result could not be confirmed. Refresh before retrying to avoid a duplicate.'
    : 'The result could not be confirmed. Refresh before retrying.' };
  const messages = {
    create: 'YouTube did not create the broadcast. Your entries are unchanged. Try again.',
    select: 'Broadcast selection was not saved. Your selection is still here. Try again.',
    update: 'YouTube did not save the details. Your edits remain here. Try again.'
  };
  return { status: 'rejected', type: 'danger', message: messages[action] };
}

function finishYoutubeChannelModalLoad(target, mode, list, bulkChooser) {
  if (bulkChooser && state.bulkDetails?.chooserTargetId !== target.id) return;
  if (!state.ui.modal.open) return;
  const activeForm = modalContent()?.querySelector('form[data-target-id]');
  if (activeForm) saveYoutubeModalDraft(activeForm);
  updatePortalFormModal(target.name, 'YouTube channel', renderYoutubeChannelModalBody(target, mode), 'select, input');
  if (!list.ok) setChannelModalStatus(target.id, 'warning', 'Broadcast list could not load. Refresh it before creating or selecting a broadcast.');
}

async function openYoutubeChannelModal(target, mode) {
  const bulkChooser = state.bulkDetails?.chooserTargetId === target.id;
  state.selectedYoutubeTargetId = target.id;
  openPortalFormModal(target.name, 'YouTube channel', renderYoutubeChannelModalBody(target, mode), 'select, input');
  const list = await ensureYoutubeBroadcasts(target.id, { silent: true, withOutcome: true });
  finishYoutubeChannelModalLoad(target, mode, list, bulkChooser);
}

async function openChannelModal(provider, targetId, mode = 'select') {
  const target = state.providerTargets.find((t) => t.id === targetId);
  if (!target) return;
  if (provider === 'youtube') return openYoutubeChannelModal(target, mode);
  if (provider === 'facebook') {
    const destination = findDestinationById(targetId);
    openPortalFormModal(target.name, 'Facebook destination', `
      ${renderStatus(`channel-modal-${targetId}`)}
      ${sessionLockCopy()}
      <form id="modal-facebook-metadata-form" class="channel-modal-form" data-target-id="${escapeHtml(targetId)}">
        <label class="field-shell">
          <span>Pre-stream title</span>
          <input class="form-control" type="text" name="title" maxlength="255" value="${escapeHtml(destination?.draftTitle || '')}" placeholder="Sunday service">
        </label>
        <label class="field-shell">
          <span>Description</span>
          <textarea class="form-control" name="description" rows="3" maxlength="5000">${escapeHtml(destination?.draftDescription || '')}</textarea>
        </label>
        <div class="panel-actions panel-actions-wrap">
          <button class="btn" type="submit" ${isSetupLocked() || isBusy(`fb-meta-${targetId}`) ? 'disabled' : ''}>${isBusy(`fb-meta-${targetId}`) ? 'Saving…' : 'Save details'}</button>
          <button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
        </div>
      </form>
    `, 'input[name="title"]');
  }
}

function openCustomTargetModal(targetId) {
  const target = state.customTargets.find((t) => t.id === targetId);
  if (!target) return;
  openPortalFormModal(target.name, 'Custom RTMP destination', `
    ${renderStatus(`custom-modal-${targetId}`)}
    ${sessionLockCopy()}
    <form id="modal-custom-target-form" class="channel-modal-form" data-target-id="${escapeHtml(targetId)}">
      <label class="field-shell">
        <span>Name</span>
        <input class="form-control" type="text" name="name" maxlength="80" required value="${escapeHtml(target.name || '')}">
      </label>
      <label class="field-shell">
        <span>RTMP URL</span>
        <input class="form-control" type="url" name="stream_url" required value="${escapeHtml(target.stream_url || '')}" placeholder="rtmps://ingest.example.com/live">
      </label>
      <label class="field-shell">
        <span>Stream key (leave blank to keep existing)</span>
        <input class="form-control" type="password" name="stream_key" autocomplete="off" placeholder="Optional replacement key">
      </label>
      <div class="panel-actions panel-actions-wrap">
        <button class="btn" type="submit" ${isSetupLocked() || isBusy(`custom-edit-${targetId}`) ? 'disabled' : ''}>${isBusy(`custom-edit-${targetId}`) ? 'Saving…' : 'Save destination'}</button>
        <button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
      </div>
    </form>
  `, 'input[name="name"]');
}

function bulkDetailTargets() {
  return state.providerTargets.filter((target) => ['youtube', 'facebook'].includes(target.provider));
}

function bulkDetailEligible(target) {
  return target.provider === 'facebook' || Boolean(findDestinationById(target.id)?.broadcast);
}

function resetBulkDetailsForWorkspace() {
  if (state.bulkDetails && state.bulkDetails.workspaceId !== state.activeWorkspaceId) state.bulkDetails = null;
}

function bulkDetailsDraft() {
  resetBulkDetailsForWorkspace();
  if (!state.bulkDetails) state.bulkDetails = {
    workspaceId: state.activeWorkspaceId, title: '', description: '', chooserTargetId: '',
    targetIds: bulkDetailTargets().filter((target) => target.selected && bulkDetailEligible(target)).map((target) => target.id),
    results: {}, restoreFocusTo: null
  };
  return state.bulkDetails;
}

function saveBulkDetailsDraft(fieldOrForm) {
  const form = fieldOrForm?.id === 'modal-bulk-titles-form' ? fieldOrForm : fieldOrForm?.closest?.('#modal-bulk-titles-form');
  if (!form) return;
  const draft = bulkDetailsDraft();
  draft.title = form.elements.title.value;
  draft.description = form.elements.description.value;
  draft.targetIds = Array.from(form.querySelectorAll('input[name="targetIds"]:checked')).map((input) => input.value);
}

function bulkDetailSelected() {
  const draft = bulkDetailsDraft();
  return bulkDetailTargets().filter((target) => draft.targetIds.includes(target.id) && bulkDetailEligible(target)
    && draft.results[target.id]?.state !== 'success');
}

function bulkDetailSubmitState() {
  const count = bulkDetailSelected().length;
  if (isBusy('bulk-titles')) return { disabled: true, label: 'Updating…', reason: 'Updating selected channels.' };
  if (isSetupLocked()) return { disabled: true, label: 'Update selected', reason: 'Stream details cannot be changed during an active session.' };
  const results = Object.values(bulkDetailsDraft().results);
  const allUpdated = [results.length > 0, results.every((result) => result.state === 'success'), !count].every(Boolean);
  if (allUpdated) {
    return { disabled: true, label: 'Updated', reason: 'Selected channels are updated. Close this dialog to start another update.' };
  }
  if (!bulkDetailTargets().some(bulkDetailEligible)) return { disabled: true, label: 'Update selected', reason: 'No eligible channels. Choose a YouTube event first.' };
  if (!count) return { disabled: true, label: 'Update selected', reason: 'Select at least one eligible channel.' };
  return { disabled: false, label: `${Object.values(bulkDetailsDraft().results).some((result) => result.state === 'failed') ? 'Retry' : 'Update'} ${countWithNoun(count, 'channel')}`, reason: '' };
}

function bulkDetailsLocked() { return isBusy('bulk-titles') || isSetupLocked(); }

function bulkDetailRowDisabled(target, result) {
  return [!bulkDetailEligible(target), bulkDetailsLocked(), result?.state === 'success'].some(Boolean);
}

function bulkDetailEligibilityLabel(target, eligible) {
  if (target.provider === 'facebook') return 'Next-stream draft';
  return eligible ? 'Event selected' : 'Choose an event first';
}

function renderBulkChooseEvent(target) {
  if (bulkDetailEligible(target)) return '';
  return `<button class="btn btn-secondary" type="button" data-action="bulk-choose-event" data-target-id="${escapeHtml(target.id)}" ${bulkDetailsLocked() ? 'disabled' : ''}>Choose event</button>`;
}

function renderBulkDetailResult(result) {
  if (!result) return '';
  return `<p class="bulk-detail-result ${result.state === 'failed' ? 'bulk-detail-error' : ''}" role="status">${result.state === 'success' ? 'Updated' : escapeHtml(result.message)}</p>`;
}

function renderBulkDetailRow(target) {
  const draft = bulkDetailsDraft();
  const eligible = bulkDetailEligible(target);
  const result = draft.results[target.id];
  const checked = draft.targetIds.includes(target.id) && eligible;
  const provider = target.provider === 'youtube' ? 'YouTube' : 'Facebook';
  const eligibility = bulkDetailEligibilityLabel(target, eligible);
  return `<div class="bulk-detail-row">
    <label class="bulk-detail-choice">
      <input type="checkbox" name="targetIds" value="${escapeHtml(target.id)}" ${checked ? 'checked' : ''} ${bulkDetailRowDisabled(target, result) ? 'disabled' : ''}>
      ${providerCardIcon(target.provider)}
      <span class="bulk-detail-identity"><strong>${escapeHtml(target.name)}</strong><span>${provider}</span>
        <span class="${!eligible ? 'bulk-detail-blocked' : ''}">${eligibility}</span></span>
    </label>
    ${renderBulkChooseEvent(target)}
    ${renderBulkDetailResult(result)}
  </div>`;
}

function bulkDetailSummary() {
  const results = Object.values(bulkDetailsDraft().results);
  const success = results.filter((result) => result.state === 'success').length;
  const failed = results.filter((result) => result.state === 'failed').length;
  if (!results.length) return '';
  return `<p class="bulk-detail-summary" role="status" aria-live="polite">Updated ${success} of ${results.length} channels.${failed ? ` ${countWithNoun(failed, 'channel')} needs attention. Your edits are kept.` : ''}</p>`;
}

function openBulkTitlesModal() {
  const draft = bulkDetailsDraft();
  if (!state.ui.modal.open && !isBusy('bulk-titles')) beginFreshBulkDetails(draft);
  const opener = state.ui.modal.open ? state.ui.modal.restoreFocusTo : document.activeElement;
  const targets = bulkDetailTargets();
  const submit = bulkDetailSubmitState();
  openPortalFormModal('Update stream details', '', `
    <p id="bulk-details-scope" class="section-copy">Update the selected event on YouTube or the next-stream draft on Facebook.</p>
    ${bulkDetailSummary()}
    <form id="modal-bulk-titles-form" class="channel-modal-form bulk-details-form">
      <div class="bulk-details-body">
        <label class="field-shell" for="bulk-details-title"><span>Title</span>
          <input id="bulk-details-title" class="form-control" type="text" name="title" maxlength="255" required value="${escapeHtml(draft.title)}" ${isBusy('bulk-titles') ? 'disabled' : ''}>
        </label>
        <label class="field-shell" for="bulk-details-description"><span>Description (optional)</span>
          <textarea id="bulk-details-description" class="form-control" name="description" rows="3" maxlength="5000" ${isBusy('bulk-titles') ? 'disabled' : ''}>${escapeHtml(draft.description)}</textarea>
        </label>
        <fieldset class="bulk-detail-targets"><legend>Apply to channels</legend>
          <p class="section-copy">Choose where these details should be applied.</p>
          ${targets.length ? targets.map(renderBulkDetailRow).join('') : '<p class="section-copy">No supported channels. Connect YouTube or Facebook to update stream details.</p>'}
        </fieldset>
        ${targets.some((target) => !bulkDetailEligible(target)) ? '<p class="bulk-detail-helper">Your edits will be kept while you choose an event.</p>' : ''}
      </div>
      <div class="bulk-details-footer">
        <div><p id="bulk-details-count" aria-live="polite">${countWithNoun(bulkDetailSelected().length, 'channel')} selected</p>
          <p id="bulk-details-reason" class="bulk-detail-helper">${submit.reason}</p></div>
        <div class="panel-actions"><button class="btn btn-secondary" type="button" data-modal-action="cancel">Cancel</button>
          <button id="bulk-details-submit" class="btn" type="submit" aria-describedby="bulk-details-count bulk-details-reason" ${submit.disabled ? 'disabled' : ''}>${submit.label}</button></div>
      </div>
    </form>
  `, { selector: '#bulk-details-title', descriptionId: 'bulk-details-scope' });
  state.ui.modal.card?.classList?.add('bulk-details-dialog');
  state.ui.modal.card?.setAttribute?.('aria-describedby', 'bulk-details-scope');
  state.ui.modal.restoreFocusTo = opener;
  draft.restoreFocusTo = opener;
}

function beginFreshBulkDetails(draft) {
  const results = Object.values(draft.results);
  if (results.length && results.every((result) => result.state === 'success')) draft.results = {};
}

function updateBulkDetailSelection(target) {
  saveBulkDetailsDraft(target);
  const submit = bulkDetailSubmitState();
  const button = previewNode('bulk-details-submit');
  if (button) { button.disabled = submit.disabled; button.textContent = submit.label; }
  const count = previewNode('bulk-details-count');
  const reason = previewNode('bulk-details-reason');
  if (count) count.textContent = `${countWithNoun(bulkDetailSelected().length, 'channel')} selected`;
  if (reason) reason.textContent = submit.reason;
}

async function chooseBulkDetailEvent(button) {
  if (isBusy('bulk-titles') || isSetupLocked()) return;
  saveBulkDetailsDraft(modalContent()?.querySelector('#modal-bulk-titles-form'));
  const draft = bulkDetailsDraft();
  draft.chooserTargetId = button.dataset.targetId;
  const restore = state.ui.modal.restoreFocusTo;
  const opening = openChannelModal('youtube', draft.chooserTargetId, 'select');
  if (state.ui.modal.open) state.ui.modal.restoreFocusTo = restore;
  await opening;
}

function returnToBulkDetailsAfterSelection(targetId) {
  const draft = state.bulkDetails;
  if (!draft) return false;
  if (draft.workspaceId !== state.activeWorkspaceId) return false;
  if (draft.chooserTargetId !== targetId) return false;
  if (!findDestinationById(targetId)?.broadcast) return false;
  draft.chooserTargetId = '';
  if (!draft.targetIds.includes(targetId)) draft.targetIds.push(targetId);
  openBulkTitlesModal();
  return true;
}

function targetToggleEndpoint(target, nextSelected) {
  const isCustom = state.customTargets.some((c) => c.id === target.id);
  const scope = isCustom ? 'streams/custom-targets' : 'providers/targets';
  return `/api/workspaces/${state.activeWorkspaceId}/${scope}/${target.id}/${nextSelected ? 'select' : 'deselect'}`;
}

function toggleAllMessage(nextSelected) {
  return nextSelected ? 'Enabling all channels…' : 'Disabling all channels…';
}

async function handleToggleAllTargets() {
  if (isSetupLocked()) return;
  const allTargets = [...state.providerTargets, ...state.customTargets];
  if (!allTargets.length) return;
  const nextSelected = !allTargets.every((item) => item.selected);
  setBusy('toggle-all-targets', true);
  setStatus('channels', 'pending', toggleAllMessage(nextSelected));
  renderChannelsPanel();
  try {
    for (const target of allTargets) {
      if (Boolean(target.selected) === nextSelected) continue;
      await apiCall('POST', targetToggleEndpoint(target, nextSelected));
    }
    await refreshWorkspaceAfterMutation('channels', nextSelected ? 'All channels enabled.' : 'All channels disabled.');
  } catch (error) {
    setStatus('channels', 'danger', apiErrorMessage(error));
  } finally {
    setBusy('toggle-all-targets', false);
    renderChannelsPanel();
  }
}

function openConfirmModal(options) {
  const active = document.activeElement;
  const backdrop = modalBackdrop();
  const content = modalContent();
  content.innerHTML = `
    <div class="modal-stack">
      <div>
        <p class="field-label">Confirm action</p>
        <h2 id="portal-modal-title">${escapeHtml(options.title)}</h2>
      </div>
      <p class="section-copy">${escapeHtml(options.copy)}</p>
      <div class="panel-actions panel-actions-wrap">
        <button class="btn ${options.confirmTone === 'danger' ? 'btn-danger' : ''}" type="button" data-modal-action="confirm">${escapeHtml(options.confirmLabel)}</button>
        <button class="btn btn-secondary" type="button" data-modal-action="cancel">${escapeHtml(options.cancelLabel || 'Cancel')}</button>
      </div>
    </div>
  `;
  backdrop.style.display = 'flex';
  backdrop.setAttribute('aria-hidden', 'false');
  state.ui.modal.open = true;
  state.ui.modal.restoreFocusTo = active;
  state.ui.modal.card = backdrop.querySelector('.modal-card');
  const confirmButton = content.querySelector('[data-modal-action="confirm"]');
  if (confirmButton) confirmButton.focus();
  return new Promise((resolve) => {
    state.ui.modal.resolver = resolve;
  });
}

function isFocusableElement(element) {
  if (element.hasAttribute('hidden')) return false;
  return element.offsetParent !== null;
}

function focusableModalItems(card) {
  return Array.from(card.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isFocusableElement);
}

function trapModalFocus(event) {
  if (!state.ui.modal.open) return;
  if (event.key !== 'Tab') return;
  const card = state.ui.modal.card;
  if (!card) return;
  const focusable = focusableModalItems(card);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
    return;
  }
  if (event.shiftKey) return;
  if (document.activeElement !== last) return;
  event.preventDefault();
  first.focus();
}

function updateDraftFromInput(target) {
  const section = target.dataset.draftSection;
  if (!section || !state.drafts[section]) return;
  state.drafts[section][target.name] = target.value;
}

function broadcastLoadSkipped(targetId, options) {
  if (options.force) return false;
  return Boolean(state.youtubeBroadcasts[targetId]);
}

function applyBroadcastResult(targetId, result) {
  state.youtubeBroadcasts[targetId] = result?.broadcasts || [];
  if (result?.selectedBroadcastId) state.youtubeBroadcastSelections[targetId] = result.selectedBroadcastId;
  const selected = getSelectedBroadcastForTarget(targetId);
  if (!selected) return;
  if (targetId !== state.selectedYoutubeTargetId) return;
  hydrateDraftsFromBroadcast(selected);
}

function youtubeBroadcastLoadResult(targetId, options, loaded) {
  const broadcasts = state.youtubeBroadcasts[targetId] || [];
  return options.withOutcome ? { ok: loaded, broadcasts } : broadcasts;
}

function cachedYoutubeBroadcastResult(targetId, options) {
  const broadcasts = state.youtubeBroadcasts[targetId] || [];
  return options.withOutcome ? { ok: Array.isArray(state.youtubeBroadcasts[targetId]), broadcasts } : broadcasts;
}

function reconcilePendingYoutubeCreate(targetId, result) {
  const pending = state.youtubeCreateNeedsRefresh[targetId];
  const confirmed = pending?.broadcastId && result.broadcasts?.some((broadcast) => broadcast.id === pending.broadcastId);
  if (confirmed) delete state.youtubeCreateNeedsRefresh[targetId];
}

async function loadYoutubeBroadcasts(targetId, options) {
  setBusy(`load-broadcasts-${targetId}`, true, { visual: options.silent !== true });
  renderYouTubeStudio();
  let loaded = false;
  try {
    const result = await apiCall('GET', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${targetId}/broadcasts`);
    applyBroadcastResult(targetId, result);
    reconcilePendingYoutubeCreate(targetId, result);
    delete state.youtubeListRefreshRequired[targetId];
    loaded = true;
    if (!options.silent) setStatus(`broadcast-list-${targetId}`, 'success', 'Broadcast list refreshed.');
  } catch (error) {
    state.youtubeListRefreshRequired[targetId] = true;
    if (!options.silent) setStatus(`broadcast-list-${targetId}`, 'danger', apiErrorMessage(error));
  } finally {
    setBusy(`load-broadcasts-${targetId}`, false);
    renderYouTubeStudio();
  }
  return youtubeBroadcastLoadResult(targetId, options, loaded);
}

async function ensureYoutubeBroadcasts(targetId, options = {}) {
  if (!targetId) return options.withOutcome ? { ok: false, broadcasts: [] } : [];
  if (broadcastLoadSkipped(targetId, options)) return cachedYoutubeBroadcastResult(targetId, options);
  return loadYoutubeBroadcasts(targetId, options);
}

async function refreshYoutubeBroadcastList(targetId) {
  if (Array.isArray(state.youtubeBroadcasts[targetId])) {
    return { ok: true, broadcasts: state.youtubeBroadcasts[targetId] };
  }
  return ensureYoutubeBroadcasts(targetId, { force: true, silent: true, withOutcome: true });
}

async function refreshWorkspaceAfterMutation(statusKey, message) {
  try {
    const loaded = await loadWorkspaceData({ silent: true });
    if (!loaded) return false;
    if (statusKey && message) setStatus(statusKey, 'success', message);
    renderApp();
    return true;
  } catch { return false; }
}

async function copyText(value, successMessage, failureKey) {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    if (failureKey) setStatus(failureKey, 'success', successMessage);
  } catch (_) {
    if (failureKey) setStatus(failureKey, 'danger', 'Copy failed. Copy it manually.');
  }
}

async function handleRotateIngestKey(deviceId) {
  const device = (state.setup.devices || []).find((entry) => entry.id === deviceId);
  if (!device) return;
  if (deviceHasKey(device)) {
    const confirmed = await openConfirmModal({
      title: `Rotate OBS key for ${device.name}?`,
      copy: 'The old OBS key stops working immediately. Emberstage cannot recover the old raw key later.',
      confirmLabel: 'Rotate key',
      confirmTone: 'danger'
    });
    if (!confirmed) return;
  }
  setBusy(`rotate-device-${deviceId}`, true);
  setStatus('encoder', 'pending', 'Generating a new one-time OBS key…');
  renderEncoderPanel();
  renderDevicesPanel();
  try {
    const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/devices/${deviceId}/ingest-key/rotate`);
    state.ingestCredentials = {
      deviceId,
      ingestServer: result.ingestServer,
      streamKey: result.streamKey,
      rotatedAt: result.rotatedAt,
      revealed: false
    };
    await refreshWorkspaceAfterMutation('encoder', 'New OBS key generated. It is hidden by default and only available now.');
    setStatus('devices', 'success', `New OBS key generated for ${device.name}.`);
  } catch (error) {
    const message = apiErrorMessage(error);
    setStatus('encoder', 'danger', message);
    setStatus('devices', 'danger', message);
  } finally {
    setBusy(`rotate-device-${deviceId}`, false);
    renderEncoderPanel();
    renderDevicesPanel();
  }
}

async function handleRevokeDevice(deviceId) {
  const device = (state.setup.devices || []).find((entry) => entry.id === deviceId);
  if (!device) return;
  const confirmed = await openConfirmModal({
    title: `Revoke ${device.name}?`,
    copy: 'This removes the dock session and the stored OBS key for that device. Pair it again later if needed.',
    confirmLabel: 'Revoke device',
    confirmTone: 'danger'
  });
  if (!confirmed) return;
  setBusy(`revoke-device-${deviceId}`, true);
  setStatus('devices', 'pending', `Revoking ${device.name}…`);
  renderDevicesPanel();
  try {
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/devices/${deviceId}/revoke`);
    if (state.ingestCredentials?.deviceId === deviceId) state.ingestCredentials = null;
    await refreshWorkspaceAfterMutation('devices', `${device.name} revoked.`);
  } catch (error) {
    setStatus('devices', 'danger', apiErrorMessage(error));
  } finally {
    setBusy(`revoke-device-${deviceId}`, false);
    renderDevicesPanel();
  }
}

function connectionWindowOpen(connectWindow) {
  return Boolean(connectWindow) && !connectWindow.closed;
}

async function providerConnectionUrl(provider) {
  const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/${provider}/connect`);
  const url = result?.url || result?.authorizationUrl;
  if (!url) throw new Error('No connection URL was returned.');
  if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Invalid connection URL.');
  return url;
}

function applyProviderConnected(provider, statusKey, connectWindow, url) {
  if (state.providers[provider]?.connected === true) {
    clearStatus(statusKey);
    return;
  }
  setStatus(statusKey, 'success', `Finish ${titleCase(provider)} sign-in in the other tab, then return here.`);
  if (!connectionWindowOpen(connectWindow)) {
    setStatus(statusKey, 'warning', 'Your browser blocked the sign-in tab. Continue using the link below.');
    state.ui.statuses[statusKey].connectUrl = url;
  }
  state.ui.statuses[statusKey].oauthPending = true;
}

async function handleConnectProvider(provider) {
  const statusKey = `provider-${provider}`;
  setBusy(`provider-connect-${provider}`, true);
  setStatus(statusKey, 'pending', `Opening ${titleCase(provider)} connection…`);
  state.ui.statuses[statusKey].oauthPending = true;
  renderChannelsPanel();
  const connectWindow = window.open('about:blank', '_blank');
  if (connectWindow) connectWindow.opener = null;
  try {
    const url = await providerConnectionUrl(provider);
    if (connectionWindowOpen(connectWindow)) connectWindow.location.href = url;
    applyProviderConnected(provider, statusKey, connectWindow, url);
  } catch (error) {
    if (connectionWindowOpen(connectWindow)) connectWindow.close();
    setStatus(statusKey, 'danger', apiErrorMessage(error));
  } finally {
    setBusy(`provider-connect-${provider}`, false);
    renderChannelsPanel();
  }
}

async function handleDisconnectProvider(provider) {
  const confirmed = await openConfirmModal({
    title: `Disconnect ${titleCase(provider)}?`,
    copy: 'Channel discovery and provider access for this provider will be removed until you reconnect it.',
    confirmLabel: 'Disconnect provider',
    confirmTone: 'danger'
  });
  if (!confirmed) return;
  setBusy(`provider-disconnect-${provider}`, true);
  setStatus(`provider-${provider}`, 'pending', `Disconnecting ${titleCase(provider)}…`);
  renderChannelsPanel();
  try {
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/${provider}/disconnect`);
    await refreshWorkspaceAfterMutation('channels', `${titleCase(provider)} disconnected.`);
  } catch (error) {
    setStatus(`provider-${provider}`, 'danger', apiErrorMessage(error));
  } finally {
    setBusy(`provider-disconnect-${provider}`, false);
    renderChannelsPanel();
  }
}

function destinationToggleVerb(selected) {
  return selected ? 'Approving' : 'Removing';
}

function destinationTogglePath(destination, targetId, selected) {
  const scope = destination.type === 'custom' ? 'streams/custom-targets' : 'providers/targets';
  return `/api/workspaces/${state.activeWorkspaceId}/${scope}/${targetId}/${selected ? 'select' : 'deselect'}`;
}

function clearPendingChannelApproval(destination, verb) {
  const status = state.ui.statuses.channels;
  const stillPending = status?.type === 'pending' && status.message === `${verb} ${destination.name}…`;
  if (destination.provider === 'youtube' && stillPending) clearStatus('channels');
}

async function toggleDestinationSelection(targetId, selected) {
  const destination = findDestinationById(targetId);
  if (!destination) return;
  const verb = destinationToggleVerb(selected);
  setBusy(`toggle-target-${targetId}`, true);
  setStatus('channels', 'pending', `${verb} ${destination.name}…`);
  renderChannelsPanel();
  try {
    await apiCall('POST', destinationTogglePath(destination, targetId, selected));
    await refreshWorkspaceAfterMutation('channels', destination.provider === 'youtube' ? '' : `${destination.name} ${selected ? 'approved for automatic go-live' : 'removed from automatic go-live approval'}.`);
    clearPendingChannelApproval(destination, verb);
  } catch (error) {
    setStatus('channels', 'danger', apiErrorMessage(error));
  } finally {
    setBusy(`toggle-target-${targetId}`, false);
    renderChannelsPanel();
  }
}

async function handleDeleteCustomTarget(targetId) {
  const target = state.customTargets.find((entry) => entry.id === targetId);
  if (!target) return;
  const confirmed = await openConfirmModal({
    title: `Delete ${target.name}?`,
    copy: 'This removes the stored custom RTMP relay destination from the workspace.',
    confirmLabel: 'Delete target',
    confirmTone: 'danger'
  });
  if (!confirmed) return;
  setBusy(`delete-custom-target-${targetId}`, true);
  setStatus('custom-targets', 'pending', `Deleting ${target.name}…`);
  renderChannelsPanel();
  try {
    await apiCall('DELETE', `/api/workspaces/${state.activeWorkspaceId}/streams/custom-targets/${targetId}`);
    await refreshWorkspaceAfterMutation('custom-targets', `${target.name} removed.`);
  } catch (error) {
    setStatus('custom-targets', 'danger', apiErrorMessage(error));
  } finally {
    setBusy(`delete-custom-target-${targetId}`, false);
    renderChannelsPanel();
  }
}

async function handleGeneratePairingCode(form) {
  const blocked = pairingBlockedReason();
  if (blocked) {
    setStatus('devices', 'warning', blocked);
    renderDevicesPanel();
    return;
  }
  const input = form.querySelector('[name="deviceName"]');
  const deviceName = input?.value.trim();
  if (!deviceName) {
    setStatus('devices', 'danger', 'Enter a device name before generating a pairing code.');
    renderDevicesPanel();
    input?.focus();
    return;
  }
  setBusy('pairing-code', true);
  setStatus('devices', 'pending', 'Generating pairing code…');
  renderDevicesPanel();
  try {
    const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/devices/link-code`, { name: deviceName });
    if (new URLSearchParams(location.search).get('desk') === '1' && result.linkCode) {
      location.replace(`emberstage://link?code=${encodeURIComponent(result.linkCode)}`);
      return;
    }
    state.linkCode = { code: result.linkCode, expiresAt: result.expiresAt, deviceName };
    startLinkCodeCountdown(result.expiresAt);
    await refreshWorkspaceAfterMutation('devices', 'Pairing code ready. Enter it in the OBS dock within ten minutes.');
  } catch (error) {
    setStatus('devices', 'danger', apiErrorMessage(error));
  } finally {
    setBusy('pairing-code', false);
    renderDevicesPanel();
  }
}

async function handleCreateCustomTarget(form) {
  const formData = new FormData(form);
  const payload = {
    name: String(formData.get('name') || '').trim(),
    stream_url: String(formData.get('stream_url') || '').trim(),
    stream_key: String(formData.get('stream_key') || '').trim()
  };
  const requiredFields = ['name', 'stream_url', 'stream_key'];
  const missing = requiredFields.find((field) => !payload[field]);
  if (missing) {
    setStatus('custom-targets', 'danger', 'Name, RTMP URL, and stream key are all required.');
    renderChannelsPanel();
    return;
  }
  setBusy('create-custom-target', true);
  setStatus('custom-targets', 'pending', 'Adding custom RTMP destination…');
  renderChannelsPanel();
  try {
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/streams/custom-targets`, payload);
    state.drafts.customTarget = { name: '', stream_url: '', stream_key: '' };
    await refreshWorkspaceAfterMutation('custom-targets', 'Custom RTMP destination added.');
  } catch (error) {
    setStatus('custom-targets', 'danger', apiErrorMessage(error));
  } finally {
    setBusy('create-custom-target', false);
    renderChannelsPanel();
  }
}

function broadcastMetadataPayload(formData) {
  return {
    title: String(formData.get('title') || '').trim(),
    description: String(formData.get('description') || '').trim(),
    privacyStatus: String(formData.get('privacyStatus') || 'private').toLowerCase(),
    latencyPreference: String(formData.get('latencyPreference') || 'normal'),
    categoryId: String(formData.get('categoryId') || '').trim() || undefined
  };
}

function broadcastCreatePayload(form) {
  const formData = new FormData(form);
  return {
    ...broadcastMetadataPayload(formData),
    scheduledStartTime: fromLocalDateTimeInput(String(formData.get('scheduledStartTime') || ''))
  };
}

function youtubeCreateGuard(target) {
  if (!target) return { status: 'rejected', type: 'danger', message: 'Choose a YouTube channel first.', render: false };
  if (state.youtubeListRefreshRequired[target.id]) {
    return { status: 'unknown', type: 'warning', message: 'Refresh the broadcast list before creating to avoid making a duplicate.', render: true };
  }
  if (state.youtubeCreateNeedsRefresh[target.id]) {
    return { status: 'unknown', type: 'warning', message: 'A previous create result still needs reconciliation. Refresh the broadcast list or select the created broadcast before trying again.', render: true };
  }
  return null;
}

function youtubeCreateValidation(payload) {
  return payload.title ? null : { status: 'rejected', type: 'danger', message: 'A title is required to create a YouTube broadcast.' };
}

async function persistYoutubeBroadcastCreate(target, payload) {
  const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${target.id}/broadcasts`, payload);
  const broadcastId = String(result?.broadcast?.id || '');
  state.youtubeBroadcastSelections[target.id] = broadcastId;
  state.youtubeBroadcasts[target.id] = null;
  await refreshWorkspaceAfterMutation(null, '');
  const refreshed = await refreshYoutubeBroadcastList(target.id);
  const confirmed = broadcastId && refreshed.ok && refreshed.broadcasts.some((broadcast) => broadcast.id === broadcastId);
  if (!confirmed) {
    const message = 'Broadcast created, but the list could not confirm it. Refresh before retrying to avoid creating a duplicate.';
    state.youtubeCreateNeedsRefresh[target.id] = { broadcastId, title: payload.title };
    return { status: 'refresh_failed', type: 'warning', message, result };
  }
  delete state.youtubeCreateNeedsRefresh[target.id];
  return { status: 'success', type: 'success', message: `Broadcast created and selected for ${target.name}.`, result };
}

async function handleCreateBroadcast(form) {
  const target = selectedYoutubeTarget();
  const guard = youtubeCreateGuard(target);
  if (guard) {
    if (target) setStatus('youtube-create', guard.type, guard.message);
    if (guard.render) renderYouTubeStudio();
    return guard;
  }
  const payload = broadcastCreatePayload(form);
  const validation = youtubeCreateValidation(payload);
  if (validation) {
    setStatus('youtube-create', validation.type, validation.message);
    renderYouTubeStudio();
    return validation;
  }
  setBusy('youtube-create', true);
  setStatus('youtube-create', 'pending', `Creating a broadcast for ${target.name}…`);
  renderYouTubeStudio();
  try {
    const outcome = await persistYoutubeBroadcastCreate(target, payload);
    setStatus('youtube-create', outcome.type, outcome.message);
    return outcome;
  } catch (error) {
    const failure = youtubeWriteFailure('create', error);
    if (failure.status === 'unknown') state.youtubeCreateNeedsRefresh[target.id] = { broadcastId: '', title: payload.title };
    setStatus('youtube-create', failure.type, failure.message);
    return failure;
  } finally {
    setBusy('youtube-create', false);
    renderYouTubeStudio();
  }
}

async function handleSelectBroadcast(targetId, broadcastId) {
  if (!broadcastId) return { status: 'rejected', type: 'danger', message: 'Choose a broadcast first.' };
  setBusy(`select-broadcast-${targetId}`, true);
  setStatus(`broadcast-list-${targetId}`, 'pending', 'Selecting broadcast…');
  renderYouTubeStudio();
  try {
    const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${targetId}/broadcasts/select`, { broadcastId });
    state.youtubeBroadcastSelections[targetId] = result?.broadcast?.id || broadcastId;
    state.youtubeBroadcasts[targetId] = null;
    await refreshWorkspaceAfterMutation(null, '');
    const refreshed = await refreshYoutubeBroadcastList(targetId);
    if (!refreshed.ok) {
      const message = 'Broadcast selection was saved, but the list could not refresh. Refresh before retrying.';
      setStatus('youtube-update', 'warning', message);
      return { status: 'refresh_failed', type: 'warning', message, result };
    }
    if (state.youtubeCreateNeedsRefresh[targetId] && refreshed.broadcasts.some((broadcast) => broadcast.id === broadcastId)) {
      delete state.youtubeCreateNeedsRefresh[targetId];
    }
    const message = 'Broadcast selection updated.';
    setStatus('youtube-update', 'success', message);
    return { status: 'success', type: 'success', message, result };
  } catch (error) {
    const failure = youtubeWriteFailure('select', error);
    setStatus(`broadcast-list-${targetId}`, failure.type, failure.message);
    return failure;
  } finally {
    setBusy(`select-broadcast-${targetId}`, false);
    renderYouTubeStudio();
  }
}

async function handleUpdateBroadcast(form) {
  const target = selectedYoutubeTarget();
  const broadcast = selectedYoutubeBroadcast();
  if (!target || !broadcast) {
    const message = 'Select a broadcast before saving details.';
    setStatus('youtube-update', 'danger', message);
    renderYouTubeStudio();
    return { status: 'rejected', type: 'danger', message };
  }
  const payload = broadcastMetadataPayload(new FormData(form));
  setBusy('youtube-update', true);
  setStatus('youtube-update', 'pending', 'Saving YouTube broadcast details…');
  renderYouTubeStudio();
  try {
    const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${target.id}/broadcasts/update`, payload);
    state.youtubeBroadcasts[target.id] = null;
    await refreshWorkspaceAfterMutation(null, '');
    const refreshed = await refreshYoutubeBroadcastList(target.id);
    if (!refreshed.ok) {
      const message = 'Broadcast details were saved, but the list could not refresh. Refresh before retrying.';
      setStatus('youtube-update', 'warning', message);
      return { status: 'refresh_failed', type: 'warning', message, result };
    }
    const message = 'Broadcast details saved.';
    setStatus('youtube-update', 'success', message);
    return { status: 'success', type: 'success', message, result };
  } catch (error) {
    const failure = youtubeWriteFailure('update', error);
    setStatus('youtube-update', failure.type, failure.message);
    return failure;
  } finally {
    setBusy('youtube-update', false);
    renderYouTubeStudio();
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function thumbnailKind(file) {
  if (file.type === 'image/jpeg') return 'jpeg';
  if (file.type === 'image/png') return 'png';
  const name = String(file.name || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'jpeg';
  if (name.endsWith('.png')) return 'png';
  return '';
}

function thumbnailRejectReason(file) {
  if (!file) return 'Choose a thumbnail file first.';
  if (!thumbnailKind(file)) return 'Thumbnail must be a JPEG or PNG image.';
  if (file.size > 2 * 1024 * 1024) return 'Keep the thumbnail under 2MB.';
  return '';
}

async function handleUploadThumbnail(targetId) {
  const file = state.youtubeThumbnailFiles[targetId];
  const rejected = thumbnailRejectReason(file);
  if (rejected) {
    setStatus('youtube-update', 'danger', rejected);
    renderYouTubeStudio();
    return;
  }
  setBusy('youtube-thumbnail', true);
  setStatus('youtube-update', 'pending', 'Uploading thumbnail…');
  renderYouTubeStudio();
  try {
    const dataBase64 = await fileToBase64(file);
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${targetId}/broadcasts/thumbnail`, {
      contentType: file.type || 'image/jpeg',
      dataBase64
    });
    delete state.youtubeThumbnailFiles[targetId];
    await refreshWorkspaceAfterMutation('youtube-update', 'Thumbnail uploaded.');
    await ensureYoutubeBroadcasts(targetId, { force: true, silent: true });
  } catch (error) {
    setStatus('youtube-update', 'danger', apiErrorMessage(error));
  } finally {
    setBusy('youtube-thumbnail', false);
    renderYouTubeStudio();
  }
}

async function handleTransitionBroadcast(targetId, status) {
  const action = status === 'live' ? 'Go live on YouTube' : 'End YouTube broadcast';
  const confirmed = await openConfirmModal({
    title: `${action}?`,
    copy: status === 'live'
      ? 'This only transitions the selected YouTube broadcast. It does not start the incoming stream or make any other destination public.'
      : 'This only completes the selected YouTube broadcast. It does not stop the incoming stream or change ingest state by itself.',
    confirmLabel: action,
    confirmTone: status === 'complete' ? 'danger' : 'success'
  });
  if (!confirmed) return;
  setBusy('youtube-transition', true);
  setStatus('youtube-update', 'pending', `${action}…`);
  renderYouTubeStudio();
  try {
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${targetId}/broadcasts/transition`, { status });
    await refreshWorkspaceAfterMutation('youtube-update', `${action} complete.`);
    await ensureYoutubeBroadcasts(targetId, { force: true, silent: true });
  } catch (error) {
    setStatus('youtube-update', 'danger', apiErrorMessage(error));
  } finally {
    setBusy('youtube-transition', false);
    renderYouTubeStudio();
  }
}

function bulkSkipReason(destination, allowedIds) {
  if (destination.provider !== 'youtube') return `${titleCase(destination.provider)} is not supported for bulk broadcast updates.`;
  if (!allowedIds.has(destination.id)) return 'Skipped because this target was not checked in the bulk list.';
  if (!getSelectedBroadcastForTarget(destination.id)) return 'Skipped because no YouTube broadcast is selected yet.';
  return '';
}

function bulkSkipType(destination) {
  return destination.provider === 'youtube' ? 'warning' : 'muted';
}

async function bulkUpdateDestination(destination, allowedIds, payload) {
  const skipped = bulkSkipReason(destination, allowedIds);
  if (skipped) return { name: destination.name, type: bulkSkipType(destination), message: skipped };
  try {
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${destination.id}/broadcasts/update`, payload);
    return { name: destination.name, type: 'success', message: 'Broadcast details updated.' };
  } catch (error) {
    return { name: destination.name, type: 'danger', message: apiErrorMessage(error) };
  }
}

async function handleBulkUpdate(form) {
  const selected = selectedDestinations();
  if (!selected.length) {
    setStatus('youtube-bulk', 'danger', 'Turn on at least one destination before running a bulk update.');
    renderYouTubeStudio();
    return;
  }
  const formData = new FormData(form);
  const payload = {
    title: String(formData.get('title') || '').trim(),
    description: String(formData.get('description') || '').trim(),
    privacyStatus: String(formData.get('privacyStatus') || 'private').toLowerCase(),
    latencyPreference: String(formData.get('latencyPreference') || 'normal'),
    categoryId: String(formData.get('categoryId') || '').trim() || undefined
  };
  const allowedIds = new Set(state.drafts.youtubeBulk.targetIds);
  const results = [];
  setBusy('youtube-bulk', true);
  setStatus('youtube-bulk', 'pending', 'Running bulk YouTube update…');
  renderYouTubeStudio();
  for (const destination of selected) {
    results.push(await bulkUpdateDestination(destination, allowedIds, payload));
  }
  state.bulkResults = results;
  try {
    await loadWorkspaceData({ silent: true });
    setStatus('youtube-bulk', 'success', 'Bulk update finished. Review each target outcome below.');
  } finally {
    setBusy('youtube-bulk', false);
    renderYouTubeStudio();
  }
}

function canStartCheckout() {
  return isBillingManager() && isCheckoutAvailable() && getWorkspaceEntitlement().plan !== 'pro';
}

function canOpenBillingPortal() {
  return isBillingManager() && Boolean(getWorkspaceSubscription().manageAvailable);
}

async function openBillingDestination({ busyKey, available, endpoint, pendingMessage, missingUrlMessage }) {
  if (isBusy(busyKey) || !available) return;
  setBusy(busyKey, true);
  setStatus('billing', 'pending', pendingMessage);
  renderSubscriptionPanel();
  try {
    const result = await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/billing/${endpoint}`);
    if (result?.url) {
      window.location.href = result.url;
      return;
    }
    throw new Error(missingUrlMessage);
  } catch (error) {
    setStatus('billing', 'danger', apiErrorMessage(error));
  } finally {
    setBusy(busyKey, false);
    renderSubscriptionPanel();
  }
}

async function handleBillingCheckout() {
  return openBillingDestination({ busyKey: 'billing-checkout', available: canStartCheckout(), endpoint: 'checkout',
    pendingMessage: 'Checking upgrade availability…', missingUrlMessage: 'Billing checkout URL was not returned.' });
}

async function handleBillingPortal() {
  return openBillingDestination({ busyKey: 'billing-portal', available: canOpenBillingPortal(), endpoint: 'portal',
    pendingMessage: 'Opening billing portal…', missingUrlMessage: 'Billing portal URL was not returned.' });
}

function isUserInteracting() {
  const activeEl = document.activeElement;
  const isEditing = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT');
  const hasPendingThumbnail = Object.keys(state.youtubeThumbnailFiles).some((key) => state.youtubeThumbnailFiles[key] !== null);
  return !!(isEditing || hasPendingThumbnail || state.ui.modal.open);
}

function handleRefreshClick() {
  hideAlert();
  setStatus('channels', 'pending', 'Refreshing workspace state…');
  setBusy('portal-refresh', true);
  Promise.resolve(loadWorkspaceData()).finally(() => setBusy('portal-refresh', false));
}

const AUTH_FAILURE_COPY = {
  VERIFICATION_EMAIL_RATE_LIMITED: 'You can request another confirmation later.',
  VERIFICATION_EMAIL_UNAVAILABLE: 'The confirmation email could not be sent. Try again.',
  VERIFICATION_EMAIL_SEND_FAILED: 'The confirmation email could not be sent. Try again.'
};

function authFailureCopy(error) {
  const known = AUTH_FAILURE_COPY[error?.message];
  if (known) return known;
  return error?.message || 'Something went wrong.';
}

function clearLocalAccount() {
  stopIncomingPreview();
  incomingPreview.identity = '';
  state.bulkDetails = null;
  if (state.ui?.modal?.open) closeModal(false);
  resetAuthFlow();
  authFeatureConfig = {};
  state.user = null;
  state.workspaces = [];
  state.activeWorkspaceId = null;
  state.activeWorkspace = null;
  state.activeWorkspaceRole = '';
  clearBillingReturnFlow();
  state.billing.workspace = null;
  state.billing.summaryError = '';
  state.billing.stickyNotice = null;
  state.providers = {};
  state.authSecuritySessions = [];
  state.authSecurityNotice = null;
  state.providerTargets = [];
  state.customTargets = [];
  state.setup = { ingestServer: '', devices: [], stream: null, destinations: [] };
  state.selectedDeviceId = '';
  state.selectedYoutubeTargetId = '';
  state.youtubeBroadcasts = {};
  state.youtubeBroadcastSelections = {};
  state.youtubeThumbnailFiles = {};
  state.youtubeModalDrafts = {};
  state.youtubeCreateNeedsRefresh = {};
  state.youtubeListRefreshRequired = {};
  state.ingestCredentials = null;
  state.linkCode = null;
  state.bulkResults = [];
  state.drafts = {
    customTarget: { name: '', stream_url: '', stream_key: '' },
    youtubeCreate: {
      title: '',
      description: '',
      privacyStatus: 'private',
      scheduledStartTime: '',
      latencyPreference: 'normal',
      categoryId: ''
    },
    youtubeUpdate: {
      title: '',
      description: '',
      privacyStatus: 'private',
      latencyPreference: 'normal',
      categoryId: ''
    },
    youtubeBulk: {
      title: '',
      description: '',
      privacyStatus: 'private',
      latencyPreference: 'normal',
      categoryId: '',
      targetIds: []
    }
  };
  state.ui.busy = {};
  state.ui.authPending = false;
  state.ui.sessionChecking = false;
  state.ui.statuses = {};
  state.ui.lastLoadedAt = null;
  const password = document.getElementById('auth-password');
  if (password) password.value = '';
}

async function requestLogout() {
  const controller = trackAbort();
  try { await apiCall('POST', '/api/auth/logout', null, { signal: controller.signal }); } catch (_) {}
  finally { releaseAbort(controller); }
}

async function backToSignIn() {
  verifyLinkInvalid = false;
  confirmBusy = false;
  registerMailSent = null;
  verifiedEmail = '';
  authNotice = null;
  state.isRegisterMode = false;
  if (state.user) await requestLogout();
  clearLocalAccount();
  showView('auth');
  syncLoader();
}

function resendNoticeFor(data) {
  if (data.verificationEmailSent === true) return { type: 'success', message: 'Confirmation link sent.' };
  return { type: 'danger', message: 'The confirmation email could not be sent. Try again.' };
}

function resendErrorNotice(error) {
  if (error?.status === 429) return { type: 'danger', message: 'You can request another confirmation later.' };
  return { type: 'danger', message: 'The confirmation email could not be sent. Try again.' };
}

async function resendConfirmation() {
  if (confirmBusy || !state.user?.emailVerificationRequired) return;
  const button = document.getElementById('auth-confirm-primary');
  if (button) button.disabled = true;
  try {
    const data = await apiCall('POST', '/api/auth/resend-verification', {});
    if (!data) return;
    const notice = resendNoticeFor(data);
    if (notice.type === 'success') registerMailSent = true;
    authNotice = notice;
  } catch (error) {
    if (error?.name === 'AbortError') return;
    authNotice = resendErrorNotice(error);
  } finally {
    if (button) button.disabled = false;
    renderAuthView();
  }
}

function finishEmailConfirmation(email) {
  pendingVerifyToken = '';
  verifyLinkInvalid = false;
  registerMailSent = null;
  confirmBusy = false;
  clearLocalAccount();
  verifiedEmail = email;
  authNotice = { type: 'success', message: 'Email confirmed. This session has ended.' };
  showView('auth');
}

function handleConfirmEmailError(error) {
  pendingVerifyToken = '';
  confirmBusy = false;
  if (error?.status === 400) {
    verifyLinkInvalid = true;
    authNotice = { type: 'danger', message: 'This confirmation link is expired or invalid. It was not used.' };
    renderAuthView();
    return;
  }
  verifyLinkInvalid = false;
  registerMailSent = null;
  verifiedEmail = '';
  clearLocalAccount();
  authNotice = { type: 'danger', message: 'We could not check the confirmation. Sign in again to check your account.' };
  showView('auth');
}

async function confirmEmail() {
  if (confirmBusy) return;
  if (!pendingVerifyToken) return;
  if (!state.user) return;
  const email = state.user.email || '';
  confirmBusy = true;
  renderAuthView();
  try {
    const data = await apiCall('POST', '/api/auth/verify-email', { token: pendingVerifyToken });
    if (!data?.success) {
      confirmBusy = false;
      renderAuthView();
      return;
    }
    finishEmailConfirmation(email);
  } catch (error) {
    handleConfirmEmailError(error);
  }
}


async function showAuthNotice(type, message) {
  authNotice = { type, message };
  paintAuthAlert();
}

async function afterAuthSuccess() {
  resetAuthFlow();
  await init();
}

function resetAuthFlow() {
  authFlow = { mode: '', email: '', methods: [] };
}

function setAuthFlowStatus(id, type, message) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = message;
  el.className = `auth-confirm-status${type === 'danger' ? ' alert-danger' : ''}`;
  el.hidden = !message;
}

function normalizeEmailFromInput(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && email.length <= 254 ? email : null;
}

async function handleMagicLinkSend() {
  const email = normalizeEmailFromInput(document.getElementById('auth-email')?.value);
  if (!email) { showAuthNotice('danger', 'Enter a valid email address first.'); return; }
  authFlow = { mode: 'otp', email, methods: ['email-otp'] };
  setAuthFlowStatus('auth-otp-status', 'info', 'Sending a sign-in code…');
  renderAuthView();
  try {
    await apiCall('POST', '/api/auth/magic-link/send', { email, callbackURL: '/app' });
    setAuthFlowStatus('auth-otp-status', 'info', 'Check your email for a six-digit code.');
  } catch (error) {
    setAuthFlowStatus('auth-otp-status', 'danger', apiErrorMessage(error));
  }
}

async function handleOtpVerify() {
  const code = String(document.getElementById('auth-otp-code')?.value || '').replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(code)) { setAuthFlowStatus('auth-otp-status', 'danger', 'Enter the six-digit code.'); return; }
  setAuthFlowStatus('auth-otp-status', 'info', 'Verifying…');
  try {
    await apiCall('POST', '/api/auth/email-otp/verify', { email: authFlow.email, otp: code });
    await afterAuthSuccess();
  } catch (error) {
    setAuthFlowStatus('auth-otp-status', 'danger', apiErrorMessage(error));
  }
}

async function handleOtpResend() {
  setAuthFlowStatus('auth-otp-status', 'info', 'Sending a new code…');
  try {
    await apiCall('POST', '/api/auth/email-otp/send', { email: authFlow.email, type: 'sign-in' });
    setAuthFlowStatus('auth-otp-status', 'info', 'A new code is on its way.');
  } catch (error) {
    setAuthFlowStatus('auth-otp-status', 'danger', apiErrorMessage(error));
  }
}

async function handleTwoFactorVerify(useBackup = false) {
  const raw = String(document.getElementById('auth-two-factor-code')?.value || '').trim();
  const value = useBackup ? raw : raw.replace(/\D/g, '').slice(0, 6);
  if (!value) { setAuthFlowStatus('auth-two-factor-status', 'danger', 'Enter a code.'); return; }
  setAuthFlowStatus('auth-two-factor-status', 'info', 'Verifying…');
  try {
    const path = useBackup ? '/api/auth/two-factor/verify-backup-code' : '/api/auth/two-factor/verify-totp';
    await apiCall('POST', path, { code: value });
    await afterAuthSuccess();
  } catch (error) {
    setAuthFlowStatus('auth-two-factor-status', 'danger', apiErrorMessage(error));
  }
}

function sessionDateCopy(value) {
  return value ? formatDateTime(value) : 'Not provided';
}

function authSessionRow(entry, index) {
  const session = entry?.session || {};
  const email = entry?.user?.email || `Account ${index + 1}`;
  const browser = session.userAgent ? String(session.userAgent).slice(0, 96) : 'Not provided';
  const unavailable = session.token ? '' : ' disabled';
  return `<div class="auth-session-row">
    <div class="auth-session-info"><strong>${escapeHtml(email)}</strong>
      <span>Session created: ${escapeHtml(sessionDateCopy(session.createdAt))}</span>
      <span>Session expires: ${escapeHtml(sessionDateCopy(session.expiresAt))}</span>
      <span>Browser information: ${escapeHtml(browser)}</span>
    </div>
    <div class="auth-session-actions">
      <button class="btn btn-secondary btn-compact" type="button" data-action="auth-session-switch" data-session-index="${index}" aria-label="Use session for ${escapeHtml(email)}"${unavailable}>Use this session</button>
      <button class="btn btn-secondary btn-compact" type="button" data-action="auth-session-revoke" data-session-index="${index}" aria-label="Revoke session for ${escapeHtml(email)}"${unavailable}>Revoke</button>
    </div>
  </div>`;
}

function authSessionTokenForButton(button) {
  const index = Number(button?.dataset?.sessionIndex);
  if (!Number.isInteger(index) || index < 0) return '';
  return String(state.authSecuritySessions[index]?.session?.token || '');
}

function securitySessionRows(sessions) {
  const list = Array.isArray(sessions) ? sessions : sessions?.sessions || [];
  state.authSecuritySessions = list.filter((entry) => entry?.session && entry?.user);
  return state.authSecuritySessions.map(authSessionRow).join('');
}

async function renderAuthSecurityPanel() {
  const host = document.getElementById('auth-security-panel');
  if (!host) return;
  host.innerHTML = '<p class="section-copy">Loading saved sign-in sessions…</p>';
  try {
    const sessions = await apiCall('GET', '/api/auth/multi-session/list');
    const rows = securitySessionRows(sessions);
    host.innerHTML = `
      <p class="section-copy">Manage saved sign-in sessions in this browser. Revoking a session signs out that account here.</p>
      ${state.authSecurityNotice ? `<div class="inline-status inline-status-${escapeHtml(state.authSecurityNotice.type)}" role="status">${escapeHtml(state.authSecurityNotice.message)}</div>` : ''}
      <p class="field-label">Account sessions</p>
      ${rows || '<p class="section-copy">No saved account sessions.</p>'}
    `;
    state.authSecurityNotice = null;
  } catch (error) {
    state.authSecuritySessions = [];
    host.innerHTML = `<p class="section-copy">Saved sign-in sessions are unavailable right now.</p><div class="inline-status inline-status-danger" role="alert">${escapeHtml(apiErrorMessage(error))}</div>`;
    state.authSecurityNotice = null;
  }
}

function setAuthSecurityError(error) {
  state.authSecurityNotice = { type: 'danger', message: apiErrorMessage(error) };
  return renderAuthSecurityPanel();
}

async function changeAccountSession(path, sessionToken) {
  try {
    await apiCall('POST', path, { sessionToken });
    state.authSecuritySessions = [];
    await init();
  } catch (error) { await setAuthSecurityError(error); }
}

async function handleAuthSessionSwitch(button) {
  const sessionToken = authSessionTokenForButton(button);
  if (sessionToken) await changeAccountSession('/api/auth/multi-session/set-active', sessionToken);
}

async function handleAuthSessionRevoke(button) {
  const sessionToken = authSessionTokenForButton(button);
  if (!sessionToken) return;
  const confirmed = await openConfirmModal({
    title: 'Revoke this session?',
    copy: 'This signs out the selected session. If you are using it, you will need to sign in again. Account data is not deleted.',
    confirmLabel: 'Revoke session',
    cancelLabel: 'Cancel',
    confirmTone: 'danger'
  });
  if (!confirmed) return;
  await changeAccountSession('/api/auth/multi-session/revoke', sessionToken);
}

function setYoutubeModalSubmit(submit, disabled, label) {
  if (!submit) return;
  submit.disabled = disabled;
  submit.textContent = label;
}

function finishYoutubeModalCreateSuccess(targetId, outcome) {
  delete state.youtubeModalDrafts[targetId];
  if (returnToBulkDetailsAfterSelection(targetId)) return outcome;
  const target = state.providerTargets.find((item) => item.id === targetId);
  if (target) updatePortalFormModal(target.name, 'YouTube channel', renderYoutubeChannelModalBody(target, 'select'), 'select, input');
  setChannelModalStatus(targetId, 'success', outcome.message);
  return outcome;
}

function finishYoutubeModalCreateFailure(targetId, outcome, submit) {
  setChannelModalStatus(targetId, outcome?.type || 'danger', outcome?.message || 'The broadcast could not be created. Your entries remain here.');
  const reconcile = youtubeOutcomeNeedsRefresh(outcome);
  setYoutubeModalSubmit(submit, isSetupLocked() || reconcile, reconcile ? 'Refresh before retrying' : 'Create & select');
  return outcome;
}

function finishModalYoutubeCreate(targetId, outcome, submit) {
  if (!state.ui.modal.open) return outcome;
  if (outcome?.status === 'success') return finishYoutubeModalCreateSuccess(targetId, outcome);
  return finishYoutubeModalCreateFailure(targetId, outcome, submit);
}

async function submitModalYoutubeCreate(form) {
  const targetId = form.dataset.targetId;
  state.selectedYoutubeTargetId = targetId;
  saveYoutubeModalDraft(form);
  clearChannelModalStatus(targetId);
  const submit = form.querySelector('button[type="submit"]');
  setYoutubeModalSubmit(submit, true, 'Creating…');
  return finishModalYoutubeCreate(targetId, await handleCreateBroadcast(form), submit);
}

function finishYoutubeModalMutationSuccess(targetId, outcome, action) {
  delete state.youtubeModalDrafts[targetId];
  if (action === 'select' && returnToBulkDetailsAfterSelection(targetId)) return outcome;
  closeModal(true);
  return outcome;
}

function finishYoutubeModalMutationFailure({ targetId, action, outcome, submit, fallbackMessage }) {
  setChannelModalStatus(targetId, outcome?.type || 'danger', outcome?.message || fallbackMessage);
  const reconcile = youtubeOutcomeNeedsRefresh(outcome);
  const labels = { select: 'Use selected broadcast', update: 'Save details' };
  const label = reconcile ? 'Refresh before retrying' : labels[action];
  setYoutubeModalSubmit(submit, isSetupLocked() || reconcile, label);
  return outcome;
}

function youtubeOutcomeNeedsRefresh(outcome) {
  return ['unknown', 'refresh_failed'].includes(outcome?.status);
}

function finishYoutubeModalMutation(context) {
  if (!state.ui.modal.open) return context.outcome;
  if (context.outcome?.status === 'success') return finishYoutubeModalMutationSuccess(context.targetId, context.outcome, context.action);
  return finishYoutubeModalMutationFailure(context);
}

async function submitYoutubeModalMutation({ form, action, run, fallbackMessage }) {
  const targetId = form.dataset.targetId;
  saveYoutubeModalDraft(form);
  clearChannelModalStatus(targetId);
  const submit = form.querySelector('button[type="submit"]');
  setYoutubeModalSubmit(submit, true, 'Saving…');
  return finishYoutubeModalMutation({ targetId, action, outcome: await run(), submit, fallbackMessage });
}

async function submitModalYoutubeSelect(form) {
  const targetId = form.dataset.targetId;
  const broadcastId = String(new FormData(form).get('broadcastId') || '').trim();
  if (!broadcastId) {
    setChannelModalStatus(targetId, 'danger', 'Choose a broadcast before continuing.');
    return;
  }
  return submitYoutubeModalMutation({ form, action: 'select', run: () => handleSelectBroadcast(targetId, broadcastId),
    fallbackMessage: 'Broadcast selection could not be confirmed.' });
}

async function submitModalYoutubeUpdate(form) {
  const targetId = form.dataset.targetId;
  state.selectedYoutubeTargetId = targetId;
  return submitYoutubeModalMutation({ form, action: 'update', run: () => handleUpdateBroadcast(form),
    fallbackMessage: 'Broadcast details could not be confirmed.' });
}

async function submitModalFacebookMetadata(form) {
  const targetId = form.dataset.targetId;
  const fd = new FormData(form);
  setBusy(`fb-meta-${targetId}`, true);
  try {
    await apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${targetId}/metadata`, {
      title: String(fd.get('title') || ''),
      description: String(fd.get('description') || '')
    });
    await refreshWorkspaceAfterMutation('channels', 'Facebook destination details saved.');
    if (state.ui.modal.open) closeModal(true);
  } catch (error) {
    setStatus(`channel-modal-${targetId}`, 'danger', apiErrorMessage(error));
    const t = state.providerTargets.find((item) => item.id === targetId);
    if (t && state.ui.modal.open) openChannelModal('facebook', targetId);
  } finally { setBusy(`fb-meta-${targetId}`, false); }
}

async function submitModalCustomTarget(form) {
  const targetId = form.dataset.targetId;
  const fd = new FormData(form);
  const payload = {
    name: String(fd.get('name') || '').trim(),
    stream_url: String(fd.get('stream_url') || '').trim()
  };
  const streamKey = String(fd.get('stream_key') || '').trim();
  if (streamKey) payload.stream_key = streamKey;
  setBusy(`custom-edit-${targetId}`, true);
  try {
    await apiCall('PUT', `/api/workspaces/${state.activeWorkspaceId}/streams/custom-targets/${targetId}`, payload);
    await refreshWorkspaceAfterMutation('custom-targets', 'Custom RTMP destination updated.');
    if (state.ui.modal.open) closeModal(true);
  } catch (error) {
    setStatus(`custom-modal-${targetId}`, 'danger', apiErrorMessage(error));
    if (state.ui.modal.open) openCustomTargetModal(targetId);
  } finally { setBusy(`custom-edit-${targetId}`, false); }
}

async function submitBulkTitleFor(target, id, title, description) {
  if (target.provider === 'facebook') {
    return apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${id}/metadata`, { title, description });
  }
  if (target.provider !== 'youtube') throw new Error('This channel does not support stream details.');
  const dest = findDestinationById(id);
  if (!dest?.broadcast) throw new Error('Choose an event first. Your edits are kept.');
  return apiCall('POST', `/api/workspaces/${state.activeWorkspaceId}/providers/targets/${id}/broadcasts/update`, bulkYoutubeMetadata(dest.broadcast, title, description));
}

function bulkYoutubeMetadata(broadcast, title, description) {
  return { title, description, privacyStatus: broadcast.privacyStatus || 'private',
    latencyPreference: broadcast.latencyPreference || 'normal' };
}

function bulkDetailsCurrent(draft) {
  return state.bulkDetails === draft && state.activeWorkspaceId === draft.workspaceId;
}

async function applyBulkDetailTarget(target, draft) {
  try {
    const result = await submitBulkTitleFor(target, target.id, draft.title.trim(), draft.description.trim());
    if (!result) throw new Error('The update could not be confirmed. Your edits are kept.');
    if (bulkDetailsCurrent(draft)) draft.results[target.id] = { state: 'success' };
  } catch (error) {
    if (bulkDetailsCurrent(draft)) draft.results[target.id] = { state: 'failed', message: apiErrorMessage(error) };
  }
}

function repaintBulkDetailOutcome(draft) {
  if (!bulkDetailsCurrent(draft)) return;
  if (!state.ui.modal.open) return;
  if (modalContent()?.querySelector('#modal-bulk-titles-form')) openBulkTitlesModal();
}

function validBulkDetailTitle(form, draft) {
  if (draft.title.trim()) return true;
  form.elements.title.setCustomValidity?.('Enter a stream title.');
  form.elements.title.reportValidity?.();
  return false;
}

async function submitModalBulkTitles(form) {
  if (isBusy('bulk-titles') || isSetupLocked()) return;
  saveBulkDetailsDraft(form);
  const draft = bulkDetailsDraft();
  const targets = bulkDetailSelected();
  if (!validBulkDetailTitle(form, draft)) return;
  if (!targets.length) { updateBulkDetailSelection(form); return; }
  setBusy('bulk-titles', true);
  openBulkTitlesModal();
  try {
    for (const target of targets) {
      if (!bulkDetailsCurrent(draft)) return;
      await applyBulkDetailTarget(target, draft);
    }
    await loadWorkspaceData({ silent: true });
  } catch {
    // Mutation outcomes remain authoritative even when the workspace refresh fails.
    if (state.bulkDetails === draft) setStatus('channels', 'warning', 'Details were applied where reported. Workspace refresh could not complete.');
  } finally {
    setBusy('bulk-titles', false);
    repaintBulkDetailOutcome(draft);
  }
}

const SUBMIT_HANDLERS = {
  'pairing-code-form': handleGeneratePairingCode,
  'custom-target-form': handleCreateCustomTarget,
  'youtube-create-form': handleCreateBroadcast,
  'youtube-update-form': handleUpdateBroadcast,
  'youtube-bulk-form': handleBulkUpdate,
  'modal-youtube-create-form': submitModalYoutubeCreate,
  'modal-youtube-select-form': submitModalYoutubeSelect,
  'modal-youtube-update-form': submitModalYoutubeUpdate,
  'modal-facebook-metadata-form': submitModalFacebookMetadata,
  'modal-custom-target-form': submitModalCustomTarget,
  'modal-bulk-titles-form': submitModalBulkTitles
};

const CLICK_HANDLERS = {
  'preview-play': () => toggleIncomingPreview(),
  'preview-mute': () => togglePreviewMute(),
  'preview-retry': () => retryIncomingPreview(),
  'preview-fullscreen': () => fullscreenIncomingPreview(),
  'invite-member': () => openInviteMemberModal(),
  'member-change-role': (b) => openMemberRoleModal(b),
  'member-remove': (b) => confirmMemberRemoval(b),
  'invitation-decline': () => declinePendingInvitation(),
  'copy-ingest-server': () => copyText(state.setup.ingestServer, 'RTMP URL copied.', 'encoder'),
  'toggle-new-key-visibility': () => {
    if (!state.ingestCredentials) return;
    state.ingestCredentials.revealed = !state.ingestCredentials.revealed;
    renderEncoderPanel();
  },
  'copy-new-key': () => { if (state.ingestCredentials) copyText(state.ingestCredentials.streamKey, 'New OBS key copied.', 'encoder'); },
  'dismiss-new-key': () => { state.ingestCredentials = null; renderEncoderPanel(); },
  'rotate-ingest-key': (b) => handleRotateIngestKey(b.dataset.deviceId),
  'revoke-device': (b) => handleRevokeDevice(b.dataset.deviceId),
  'select-device': (b) => { state.selectedDeviceId = b.dataset.deviceId; renderEncoderPanel(); renderDevicesPanel(); },
  'copy-link-code': () => { if (state.linkCode) copyText(state.linkCode.code, 'Pairing code copied.', 'devices'); },
  'connect-provider': (b) => handleConnectProvider(b.dataset.provider),
  'disconnect-provider': (b) => handleDisconnectProvider(b.dataset.provider),
  'delete-custom-target': (b) => handleDeleteCustomTarget(b.dataset.targetId),
  'open-channel-modal': (b) => openChannelModal(b.dataset.provider, b.dataset.targetId),
  'open-custom-modal': (b) => openCustomTargetModal(b.dataset.targetId),
  'open-bulk-titles-modal': () => openBulkTitlesModal(),
  'toggle-all-targets': () => handleToggleAllTargets(),
  'open-view': (b) => setActiveView(b.dataset.view),
  'refresh-broadcasts': (b) => ensureYoutubeBroadcasts(b.dataset.targetId, { force: true }),
  'select-broadcast': (b) => handleSelectBroadcast(b.dataset.targetId, b.dataset.broadcastId),
  'upload-thumbnail': (b) => handleUploadThumbnail(b.dataset.targetId),
  'transition-broadcast': (b) => handleTransitionBroadcast(b.dataset.targetId, b.dataset.status),
  'billing-checkout': () => handleBillingCheckout(),
  'billing-portal': () => handleBillingPortal(),
  'billing-manual-retry': async () => {
    setBusy('billing-verify', true);
    try { await verifyBillingReturn({ manualOnly: true }); }
    finally { setBusy('billing-verify', false); }
  },
  'billing-dismiss-return': () => {
    if (state.billing.returnFlow?.checking) return;
    clearBillingReturnFlow(); clearStatus('billing'); renderSubscriptionPanel();
  },
  'auth-session-switch': async (b) => {
    const sessionToken = authSessionTokenForButton(b);
    if (!sessionToken) return;
    try {
      await apiCall('POST', '/api/auth/multi-session/set-active', { sessionToken });
      await init();
    } catch (error) {
      state.authSecurityNotice = { type: 'danger', message: apiErrorMessage(error) };
      await renderAuthSecurityPanel();
    }
  },
  'auth-session-revoke': async (b) => {
    const sessionToken = authSessionTokenForButton(b);
    if (!sessionToken) return;
    const confirmed = await openConfirmModal({
      title: 'Revoke this session?',
      copy: 'This signs out the selected session. If you are using it, you will need to sign in again. Account data is not deleted.',
      confirmLabel: 'Revoke session',
      cancelLabel: 'Cancel',
      confirmTone: 'danger'
    });
    if (!confirmed) return;
    try {
      await apiCall('POST', '/api/auth/multi-session/revoke', { sessionToken });
      await init();
    } catch (error) {
      state.authSecurityNotice = { type: 'danger', message: apiErrorMessage(error) };
      await renderAuthSecurityPanel();
    }
  }
};

async function handleModalYtMode(button) {
  const t = state.providerTargets.find((item) => item.id === button.dataset.targetId);
  if (!t) return;
  const activeForm = modalContent()?.querySelector('form[data-target-id]');
  if (activeForm) saveYoutubeModalDraft(activeForm);
  updatePortalFormModal(t.name, 'YouTube channel', renderYoutubeChannelModalBody(t, button.dataset.mode), 'select, input');
}

function pendingYoutubeCreateResolution(pending, broadcasts) {
  if (pending.broadcastId && broadcasts.some((broadcast) => broadcast.id === pending.broadcastId)) return 'confirmed';
  if (!pending.broadcastId && broadcasts.length) return 'review';
  return 'unconfirmed';
}

function showPendingYoutubeCreateRefresh(targetId, target, pending, broadcasts) {
  const resolution = pendingYoutubeCreateResolution(pending, broadcasts);
  if (resolution === 'unconfirmed') {
    setChannelModalStatus(targetId, 'warning', 'The list refreshed, but the earlier create result is still unconfirmed. Do not retry create yet.');
    return;
  }
  if (resolution === 'confirmed') delete state.youtubeCreateNeedsRefresh[targetId];
  if (state.youtubeModalDrafts[targetId]?.mode === 'create') delete state.youtubeModalDrafts[targetId];
  updatePortalFormModal(target.name, 'YouTube channel', renderYoutubeChannelModalBody(target, 'select'), 'select, input');
  const message = resolution === 'confirmed'
    ? 'The created broadcast is now in the refreshed list. Select it to finish setup.'
    : 'Review the refreshed list and select the intended broadcast before retrying create.';
  setChannelModalStatus(targetId, 'warning', message);
}

function updateYoutubeModalBroadcastOptions(targetId, broadcasts) {
  const modal = modalContent();
  const select = modal?.querySelector('#modal-youtube-select-form select[name="broadcastId"]');
  if (select) {
    const previous = select.value;
    const selected = broadcasts.some((broadcast) => broadcast.id === previous)
      ? previous : state.youtubeBroadcastSelections[targetId] || '';
    select.innerHTML = `<option value="">Choose a broadcast…</option>${channelModalBroadcastOptions(broadcasts, selected)}`;
    select.value = selected;
    const submit = modal.querySelector('#modal-youtube-select-form button[type="submit"]');
    if (submit) { submit.disabled = isSetupLocked() || !broadcasts.length; submit.textContent = 'Use selected broadcast'; }
  }
  const updateSubmit = modal?.querySelector('#modal-youtube-update-form button[type="submit"]');
  if (updateSubmit) { updateSubmit.disabled = isSetupLocked(); updateSubmit.textContent = 'Save details'; }
}

function updateYoutubeCreateSubmit(targetId) {
  if (state.youtubeCreateNeedsRefresh[targetId] || state.youtubeListRefreshRequired[targetId]) return;
  const submit = modalContent()?.querySelector('#modal-youtube-create-form button[type="submit"]');
  const busy = isBusy('youtube-create');
  setYoutubeModalSubmit(submit, isSetupLocked() || busy, busy ? 'Creating…' : 'Create & select');
}

async function handleModalRefreshBroadcasts(button) {
  const targetId = button.dataset.targetId;
  const t = state.providerTargets.find((item) => item.id === targetId);
  if (!t) return;
  const activeForm = modalContent()?.querySelector('form[data-target-id]');
  if (activeForm) saveYoutubeModalDraft(activeForm);
  const pending = state.youtubeCreateNeedsRefresh[targetId];
  const createMode = Boolean(modalContent()?.querySelector('#modal-youtube-create-form'));
  const result = await ensureYoutubeBroadcasts(targetId, { force: true, silent: true, withOutcome: true });
  if (!state.ui.modal.open) return;
  if (!result.ok) {
    setChannelModalStatus(targetId, 'warning', 'Broadcast list could not refresh. Your entries are unchanged; try Refresh again.');
    return;
  }
  if (pending) {
    showPendingYoutubeCreateRefresh(targetId, t, pending, result.broadcasts);
    return;
  }
  if (createMode) updateYoutubeCreateSubmit(targetId);
  else updateYoutubeModalBroadcastOptions(targetId, result.broadcasts);
  setChannelModalStatus(targetId, 'success', 'Broadcast list refreshed.');
}

async function handleSelectYoutubeTargetButton(button) {
  state.selectedYoutubeTargetId = button.dataset.targetId;
  setBusy('youtube-target', true);
  try {
    await ensureYoutubeBroadcasts(state.selectedYoutubeTargetId, { silent: true });
    hydrateDraftsFromBroadcast(selectedYoutubeBroadcast());
    renderYouTubeStudio();
  } finally { setBusy('youtube-target', false); }
}

const CLICK_ASYNC_HANDLERS = {
  'bulk-choose-event': chooseBulkDetailEvent,
  'invitation-cancel': cancelInvitation,
  'invitation-accept': acceptPendingInvitation,
  'modal-yt-mode': handleModalYtMode,
  'modal-refresh-broadcasts': handleModalRefreshBroadcasts,
  'select-youtube-target': handleSelectYoutubeTargetButton
};

const AUTH_CONFIRM_ACTIONS = {
  confirm: () => confirmEmail(),
  'check-email': () => resendConfirmation(),
  invalid: () => backToSignIn()
};

function authPendingBlocked() {
  return Boolean(state.ui.authPending) || Boolean(accountAuthPending);
}

function authSubmitBlocked() {
  return authPendingBlocked() || confirmBusy;
}

function authToggleBlocked() {
  return !verificationAvailable || authSubmitBlocked();
}

function shouldRefreshWorkspace() {
  if (document.visibilityState !== 'visible') return false;
  if (!state.user) return false;
  if (!state.activeWorkspaceId) return false;
  return !isUserInteracting();
}

function refreshWorkspaceWhenVisible() {
  if (!shouldRefreshWorkspace()) return undefined;
  return loadWorkspaceData({ silent: true });
}

function resetAuthToggleState() {
  verifiedEmail = '';
  state.isRegisterMode = false;
  authNotice = null;
}

function handleAuthToggleClick(event) {
  event.preventDefault();
  if (authCardMode() === 'verified') {
    if (authPendingBlocked()) return;
    resetAuthToggleState();
    renderAuthView();
    return;
  }
  if (authToggleBlocked()) return;
  state.isRegisterMode = !state.isRegisterMode;
  authNotice = null;
  renderAuthView();
}

function handleAuthConfirmPrimaryClick() {
  const action = AUTH_CONFIRM_ACTIONS[authCardMode()];
  if (action) action();
}

function handleAuthConfirmBackClick(event) {
  event.preventDefault();
  if (confirmBusy) return;
  backToSignIn();
}

function handleAuthFlowBackClick() {
  resetAuthFlow();
  renderAuthView();
}

function beginAuthSubmit() {
  const submitButton = document.getElementById('auth-submit-btn');
  return {
    submitButton,
    idleLabel: submitButton.textContent,
    controller: trackAbort(),
    generation: ++state.ui.authGeneration,
    registering: state.isRegisterMode,
    email: document.getElementById('auth-email').value,
    password: document.getElementById('auth-password').value
  };
}

function requireWorkspaceName() {
  const workspaceName = document.getElementById('reg-workspace').value;
  if (!workspaceName) throw new Error('Workspace name is required for registration.');
}

function setAuthSubmitBusy(submit, label) {
  submit.submitButton.disabled = true;
  submit.submitButton.textContent = label;
  state.ui.authPending = true;
  updateAuthMethodsVisibility();
  syncLoader();
}

function resetAuthSubmit(submit) {
  state.ui.authPending = false;
  syncLoader();
  submit.submitButton.disabled = false;
  submit.submitButton.textContent = submit.idleLabel;
  updateAuthMethodsVisibility();
}

function apply2faChallenge(loginResult, email) {
  const methods = Array.isArray(loginResult.methods) ? loginResult.methods : ['totp'];
  authFlow = { mode: 'two-factor', email, methods };
  renderAuthView();
}

async function submitRegistration(submit) {
  const registered = await apiCall('POST', '/api/auth/register', {
    email: submit.email,
    password: submit.password,
    workspaceName: document.getElementById('reg-workspace').value
  }, { signal: submit.controller.signal });
  registerMailSent = registered?.verificationEmailSent === true;
}

async function submitLogin(submit) {
  registerMailSent = null;
  const loginResult = await apiCall('POST', '/api/auth/login', { email: submit.email, password: submit.password }, { signal: submit.controller.signal });
  if (submit.generation !== state.ui.authGeneration) return true;
  if (loginResult?.twoFactorRequired !== true) return false;
  apply2faChallenge(loginResult, submit.email);
  return true;
}

async function submitAuthCredentials(submit) {
  if (submit.registering && !verificationAvailable) {
    authNotice = { type: 'danger', message: 'The confirmation email could not be sent. Try again.' };
    state.isRegisterMode = false;
    renderAuthView();
    return;
  }
  if (submit.registering) requireWorkspaceName();
  setAuthSubmitBusy(submit, submit.registering ? 'Creating workspace…' : 'Signing in…');
  if (submit.registering) await submitRegistration(submit);
  else if (await submitLogin(submit)) return;
  if (submit.generation !== state.ui.authGeneration) return;
  await init();
}

async function handleAuthFormSubmit(event) {
  event.preventDefault();
  if (authSubmitBlocked()) return;
  const submit = beginAuthSubmit();
  authNotice = null;
  verifiedEmail = '';
  if (submit.registering) registerMailSent = null;
  try {
    await submitAuthCredentials(submit);
  } catch (error) {
    if (submit.generation !== state.ui.authGeneration) return;
    if (error?.name === 'AbortError') return;
    authNotice = { type: 'danger', message: authFailureCopy(error) };
    renderAuthView();
  } finally {
    releaseAbort(submit.controller);
    if (submit.generation !== state.ui.authGeneration) return;
    resetAuthSubmit(submit);
  }
}

async function handleLogoutClick() {
  setBusy('logout', true);
  pendingVerifyToken = '';
  verifyLinkInvalid = false;
  registerMailSent = null;
  verifiedEmail = '';
  resetAuthFlow();
  authNotice = null;
  confirmBusy = false;
  try { await requestLogout(); }
  finally { setBusy('logout', false); }
  clearLocalAccount();
  showView('auth');
  syncLoader();
}

function handleHashChange() {
  if (String(window.location?.hash || '').startsWith('#verify-email=')) return init();
  if (!state.user) return;
  setActiveView(activeViewFromLocation(), { skipHash: true });
}

function handleDraftInput(event) {
  if (event.target.id === 'bulk-details-title') event.target.setCustomValidity('');
  if (event.target.id === 'preview-volume') setPreviewVolume(event.target);
  saveBulkDetailsDraft(event.target);
  if (event.target.matches('[data-draft-section]')) updateDraftFromInput(event.target);
  saveYoutubeModalDraft(event.target);
}

function handleEncoderDeviceChange(target) {
  state.selectedDeviceId = target.value;
  renderEncoderPanel();
  renderDevicesPanel();
}

function handleThumbnailInputChange(target) {
  const targetId = target.dataset.targetId;
  const file = target.files?.[0] || null;
  state.youtubeThumbnailFiles[targetId] = file;
  setStatus('youtube-update', file ? 'success' : 'muted', file ? `${file.name} ready to upload.` : 'No thumbnail selected.');
  renderYouTubeStudio();
}

function handleBulkTargetChange(target) {
  const targetId = target.dataset.targetId;
  const bulkIds = state.drafts.youtubeBulk.targetIds;
  if (!target.checked) {
    state.drafts.youtubeBulk.targetIds = bulkIds.filter((id) => id !== targetId);
    renderYouTubeStudio();
    return;
  }
  if (!bulkIds.includes(targetId)) bulkIds.push(targetId);
  renderYouTubeStudio();
}

function handleBroadcastRadioChange(target) {
  const activeTarget = selectedYoutubeTarget();
  if (!activeTarget) return;
  state.youtubeBroadcastSelections[activeTarget.id] = target.value;
  hydrateDraftsFromBroadcast(selectedYoutubeBroadcast());
  renderYouTubeStudio();
}

function toggleTargetChange(target) {
  toggleDestinationSelection(target.dataset.targetId, target.checked);
}

const CHANGE_HANDLERS = [
  [(target) => target.id === 'invite-role' || target.id === 'member-role', updateMemberRoleHint],
  [(target) => target.id === 'encoder-device-select', handleEncoderDeviceChange],
  [(target) => target.matches('[data-action="thumbnail-input"]'), handleThumbnailInputChange],
  [(target) => target.matches('[data-action="toggle-provider-target"]'), toggleTargetChange],
  [(target) => target.matches('[data-action="toggle-custom-target"]'), toggleTargetChange],
  [(target) => target.matches('[data-action="toggle-bulk-target"]'), handleBulkTargetChange],
  [(target) => target.matches('[data-action="pick-broadcast-radio"]'), handleBroadcastRadioChange]
];

function handleDocumentChange(event) {
  const target = event.target;
  if (target.closest?.('#modal-bulk-titles-form')) updateBulkDetailSelection(target);
  saveYoutubeModalDraft(target);
  const match = CHANGE_HANDLERS.find(([applies]) => applies(target));
  if (match) match[1](target);
}

function handleDocumentSubmit(event) {
  const handler = SUBMIT_HANDLERS[event.target.id];
  if (!handler) return;
  event.preventDefault();
  handler(event.target);
}

function handleModalBackdropClick(event) {
  if (event.target === modalBackdrop()) closeModal(false);
}

const MODAL_ACTION_HANDLERS = {
  confirm: () => closeModal(true),
  cancel: () => closeModal(false),
  'invite-submit': () => submitInviteMember(),
  'member-role-submit': (button) => submitMemberRole(button),
  'member-remove-confirm': (button) => confirmMemberRemove(button)
};

async function handleDocumentClick(event) {
  const button = event.target.closest('[data-action], [data-modal-action], #portal-modal-close');
  if (!button) return;
  if (button.id === 'portal-modal-close') {
    closeModal(false);
    return;
  }
  const modalAction = MODAL_ACTION_HANDLERS[button.dataset.modalAction];
  if (modalAction) {
    await modalAction(button);
    return;
  }
  const action = button.dataset.action;
  const asyncHandler = CLICK_ASYNC_HANDLERS[action];
  if (asyncHandler) {
    await asyncHandler(button);
    return;
  }
  const handler = CLICK_HANDLERS[action];
  if (handler) await handler(button);
}

function handleDocumentKeydown(event) {
  if (event.key === 'Escape' && state.ui.modal.open) {
    closeModal(false);
    return;
  }
  trapModalFocus(event);
}

function handlePageHide() {
  state.ui.sessionChecking = false;
  state.ui.authPending = false;
  resetAccountAuthPending();
  clearStartupHold();
  abortTracked();
  syncLoader();
}

function handlePageShow(event) {
  if (!event.persisted) return;
  state.ui.sessionChecking = false;
  state.ui.authPending = false;
  resetAccountAuthPending();
  syncLoader();
}

function bindPasswordAuthControls() {
  document.getElementById('magic-link-auth-button')?.addEventListener('click', () => handleMagicLinkSend());
  document.getElementById('auth-otp-verify')?.addEventListener('click', () => handleOtpVerify());
  document.getElementById('auth-otp-resend')?.addEventListener('click', () => handleOtpResend());
  document.getElementById('auth-otp-back')?.addEventListener('click', handleAuthFlowBackClick);
  document.getElementById('auth-two-factor-verify')?.addEventListener('click', () => handleTwoFactorVerify(false));
  document.getElementById('auth-two-factor-backup')?.addEventListener('click', () => handleTwoFactorVerify(true));
  document.getElementById('auth-two-factor-back')?.addEventListener('click', handleAuthFlowBackClick);
  document.getElementById('auth-form').addEventListener('submit', handleAuthFormSubmit);
}

function bindAuthControls() {
  document.getElementById('auth-toggle-link').addEventListener('click', handleAuthToggleClick);
  for (const provider of ACCOUNT_AUTH_PROVIDERS) {
    document.getElementById(`${provider}-auth-button`)?.addEventListener('click', () => startAccountAuth(provider));
  }
  document.getElementById('auth-confirm-primary')?.addEventListener('click', handleAuthConfirmPrimaryClick);
  document.getElementById('auth-confirm-back')?.addEventListener('click', handleAuthConfirmBackClick);
  bindPasswordAuthControls();
}

function setupEventListeners() {
  if (state.listenersBound) return;
  state.listenersBound = true;

  window.addEventListener('focus', refreshWorkspaceWhenVisible);
  document.addEventListener('visibilitychange', () => {
    syncIncomingPreview();
    refreshWorkspaceWhenVisible();
  });
  setInterval(refreshWorkspaceWhenVisible, 10000);

  bindAuthControls();

  document.getElementById('logout-btn').addEventListener('click', handleLogoutClick);
  window.addEventListener('hashchange', handleHashChange);
  document.getElementById('refresh-portal-btn').addEventListener('click', handleRefreshClick);
  document.addEventListener('input', handleDraftInput);
  document.addEventListener('change', handleDocumentChange);
  document.addEventListener('submit', handleDocumentSubmit);
  document.addEventListener('click', handleDocumentClick);
  modalBackdrop().addEventListener('click', handleModalBackdropClick);
  document.addEventListener('keydown', handleDocumentKeydown);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('pageshow', handlePageShow);
}

async function openActiveWorkspace() {
  setBusy('portal-open', true);
  try {
    await loadWorkspaceData();
  } finally {
    setBusy('portal-open', false);
  }
  await resumeBillingReturnFlowIfNeeded();
}

async function loadPortalSession(signal) {
  const meData = await apiCall('GET', '/api/auth/me', null, { signal });
  if (signal.aborted) return;
  if (!meData?.success) {
    showView('auth');
    return;
  }
  state.user = meData.user;
  if (confirmationHold(meData.user)) {
    state.activeWorkspaceId = null;
    state.activeWorkspace = null;
    showView('auth');
    return;
  }
  const wsData = await apiCall('GET', '/api/workspaces', null, { signal });
  if (signal.aborted) return;
  if (!wsData?.workspaces?.length) {
    showView('auth');
    return;
  }
  state.workspaces = wsData.workspaces;
  state.activeWorkspaceId = wsData.workspaces[0].id;
  showView('app');
  hideAlert();
  await openActiveWorkspace();
}

async function init() {
  takeVerifyTokenFromLocation();
  takeAccountAuthNoticeFromLocation();
  primeBillingReturnFlowFromLocation();
  initPortalTheme();
  setupEventListeners();
  const sessionAbort = trackAbort();
  beginStartupHold();
  state.ui.sessionChecking = true;
  syncLoader();
  window.__emberstageBackdrop?.start();
  try {
    await configureProductAuth();
    if (sessionAbort.signal.aborted) return;
    await loadPortalSession(sessionAbort.signal);
  } catch (error) {
    if (error?.name === 'AbortError') return;
    showView('auth');
  } finally {
    releaseAbort(sessionAbort);
    state.ui.sessionChecking = false;
    finishStartupPresentation();
  }
}

document.addEventListener('DOMContentLoaded', init);

const ANIMATION_258_SOURCE_SHA256 = '829194cc2f0c9b2368037350b461f0c216fc6a826f26386754d165fdaedfaa5a';
const ANIMATION_33_SOURCE_SHA256 = 'ec82cbb75876c0ca981b0b1ae2ed9c1eba0135c533b8d1feab971ae20ed04fcc';
const BACKDROP_MAX_EDGE = 1280;

const vs = `attribute vec2 a_position;
varying vec2 v_texCoord;
void main() {
  v_texCoord = a_position * 0.5 + 0.5;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;
const fs = `precision highp float;
uniform float u_time;
uniform vec2 u_resolution;
uniform vec2 u_mouse;

// Simplex-inspired 2D noise / wave functions
vec2 hash(vec2 p) {
    p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
    return -1.0 + 2.0 * fract(sin(p) * 43758.5453123);
}

float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(dot(hash(i + vec2(0.0, 0.0)), f - vec2(0.0, 0.0)),
                   dot(hash(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0)), u.x),
               mix(dot(hash(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0)),
                   dot(hash(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0)), u.x), u.y);
}

void main() {
    vec2 st = gl_FragCoord.xy / u_resolution.xy;
    vec2 pos = (st - 0.5) * vec2(u_resolution.x / u_resolution.y, 1.0);

    // Normalized mouse coordinates
    vec2 mouse = (u_mouse / u_resolution.xy - 0.5) * vec2(u_resolution.x / u_resolution.y, 1.0);
    float mouseDist = length(pos - mouse);
    float mouseGlow = smoothstep(0.6, 0.0, mouseDist) * 0.12;

    float t = u_time * 0.22;

    // Multi-octave gentle flowing organic waves
    float n1 = noise(pos * 1.4 + vec2(t * 0.35, t * 0.2));
    float n2 = noise(pos * 2.8 - vec2(t * 0.25, t * 0.4) + n1 * 0.5);
    float n3 = noise(pos * 4.2 + vec2(t * 0.15, -t * 0.25) + n2 * 0.3);

    // Warm subtle ember glow centers drifting smoothly
    vec2 c1 = vec2(sin(t * 0.5) * 0.45, cos(t * 0.4) * 0.35);
    vec2 c2 = vec2(-0.35 + cos(t * 0.35) * 0.3, 0.25 + sin(t * 0.45) * 0.25);
    vec2 c3 = vec2(0.3 + sin(t * 0.6) * 0.2, -0.3 + cos(t * 0.5) * 0.2);

    float d1 = length(pos - c1);
    float d2 = length(pos - c2);
    float d3 = length(pos - c3);

    float blob1 = smoothstep(0.9, 0.05, d1 + n1 * 0.22);
    float blob2 = smoothstep(0.8, 0.05, d2 + n2 * 0.18);
    float blob3 = smoothstep(0.7, 0.05, d3 + n3 * 0.15);

    // Light Theme Palette:
    // Pristine surface base: #f8faff to #eef3fb
    vec3 baseWhite = vec3(248.0/255.0, 250.0/255.0, 255.0/255.0);
    vec3 softIceBlue = vec3(232.0/255.0, 240.0/255.0, 254.0/255.0);
    // Delicate ember orange glow (#ff621f) and warm apricot/peach (#ffa875)
    vec3 emberPeach = vec3(255.0/255.0, 218.0/255.0, 196.0/255.0);
    vec3 emberOrange = vec3(255.0/255.0, 115.0/255.0, 45.0/255.0);
    vec3 sunGold = vec3(255.0/255.0, 185.0/255.0, 100.0/255.0);

    // Blend base background
    vec3 col = mix(baseWhite, softIceBlue, st.y * 0.65 + n1 * 0.15);

    // Soft warm diffusion layers (kept elegant, clean, high-key for light mode)
    col = mix(col, emberPeach, blob1 * 0.35);
    col = mix(col, sunGold, blob2 * 0.22);
    col = mix(col, emberOrange, (blob3 * 0.12 + mouseGlow));

    // Subtle micro-sheen across diagonal
    float sheen = smoothstep(0.3, 0.7, n2 * 0.5 + 0.5) * 0.06;
    col += vec3(sheen);

    // Soft light vignette
    float edge = length(st - 0.5);
    col = mix(col, baseWhite, smoothstep(0.35, 0.85, edge) * 0.25);

    gl_FragColor = vec4(col, 1.0);
}
`;

const darkFs = `precision highp float;

uniform float u_time;
uniform vec2 u_resolution;
uniform vec2 u_mouse;
varying vec2 v_texCoord;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = rot * p * 2.0;
    a *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = v_texCoord;
  vec2 aspect = vec2(u_resolution.x / max(u_resolution.y, 1.0), 1.0);
  vec2 p = (uv - 0.5) * aspect;

  float t = u_time * 0.12;
  vec2 mouseNorm = (u_mouse / max(u_resolution, vec2(1.0))) - 0.5;

  float q = fbm(p * 1.6 + vec2(t * 0.6, -t * 0.4));
  float r = fbm(p * 2.2 + vec2(q + t * 0.3, -q + t * 0.5) + mouseNorm * 0.15);

  vec3 obsidianDeep = vec3(0.039, 0.059, 0.078);
  vec3 obsidianMid  = vec3(0.075, 0.102, 0.135);
  vec3 emberOrange  = vec3(1.0, 0.333, 0.0);
  vec3 emberAmber   = vec3(1.0, 0.55, 0.1);

  vec3 col = mix(obsidianDeep, obsidianMid, smoothstep(0.2, 0.8, r));

  // Subtle flowing ember aura
  float emberMask = smoothstep(0.52, 0.88, r) * smoothstep(0.95, 0.15, length(p * 0.85));
  col += emberOrange * emberMask * 0.18;
  col += emberAmber * pow(emberMask, 2.0) * 0.10;

  // Soft vignette
  float vignette = smoothstep(1.25, 0.25, length(p));
  col *= mix(0.65, 1.0, vignette);

  gl_FragColor = vec4(col, 1.0);
}`;

function backdropReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

function mountPortalBackdrop() {
  const root = document.querySelector('.portal-backdrop');
  const canvas = document.getElementById('portal-backdrop-canvas');
  if (!root) return;
  if (!canvas) return;
  if (canvas.dataset.bound === '1') return;
  canvas.dataset.bound = '1';
  canvas.setAttribute('aria-hidden', 'true');

  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, powerPreference: 'low-power' })
    || canvas.getContext('experimental-webgl');
  if (!gl) return;

  function compile(type, src) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  const vertex = compile(gl.VERTEX_SHADER, vs);
  if (!vertex) return;
  function createThemeProgram(source) {
    const program = gl.createProgram();
    const fragment = compile(gl.FRAGMENT_SHADER, source);
    if (!program || !fragment) return null;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    return {
      program,
      position: gl.getAttribLocation(program, 'a_position'),
      uTime: gl.getUniformLocation(program, 'u_time'),
      uRes: gl.getUniformLocation(program, 'u_resolution'),
      uMouse: gl.getUniformLocation(program, 'u_mouse')
    };
  }
  const programs = { light: createThemeProgram(fs), dark: createThemeProgram(darkFs) };
  if (!programs.light || !programs.dark) return;
  const themeQuery = window.matchMedia?.('(prefers-color-scheme: dark)');
  const motionQuery = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  const activeTheme = () => {
    const choice = document.documentElement.dataset.theme;
    return choice === 'light' || choice === 'dark' ? choice : themeQuery?.matches ? 'dark' : 'light';
  };

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  let mouse = { x: 0, y: 0 };
  let frame = 0;
  let running = false;
  let lastTimeMs = 0;

  function drawingSize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = (rect.width || 1280) * dpr;
    const height = (rect.height || 720) * dpr;
    const scale = Math.min(1, BACKDROP_MAX_EDGE / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  }

  function syncSize() {
    const size = drawingSize();
    if (canvas.width !== size.width || canvas.height !== size.height) {
      canvas.width = size.width;
      canvas.height = size.height;
      mouse = { x: canvas.width / 2, y: canvas.height / 2 };
    }
  }

  function draw(timeMs) {
    if (gl.isContextLost()) return stop();
    lastTimeMs = timeMs;
    syncSize();
    const { program, position, uTime, uRes, uMouse } = programs[activeTheme()];
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.viewport(0, 0, canvas.width, canvas.height);
    if (uTime) gl.uniform1f(uTime, timeMs * 0.001);
    if (uRes) gl.uniform2f(uRes, canvas.width, canvas.height);
    if (uMouse) gl.uniform2f(uMouse, mouse.x, mouse.y);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function tick(timeMs) {
    frame = 0;
    if (!running) return;
    draw(timeMs);
    if (running) frame = window.requestAnimationFrame(tick);
  }

  function stop() {
    running = false;
    if (frame) window.cancelAnimationFrame(frame);
    frame = 0;
  }

  function start() {
    if (running) return;
    if (backdropReducedMotion()) return;
    if (document.hidden) return;
    if (gl.isContextLost()) return;
    running = true;
    frame = window.requestAnimationFrame(tick);
  }

  function onPointer(event) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (event.clientX - rect.left) / rect.width;
    const ny = 1 - ((event.clientY - rect.top) / rect.height);
    mouse.x = nx * canvas.width;
    mouse.y = ny * canvas.height;
  }

  window.addEventListener('pointermove', onPointer, { passive: true });
  function listenForChange(query, callback) {
    if (query?.addEventListener) query.addEventListener('change', callback);
    else if (query?.addListener) query.addListener(callback);
  }
  listenForChange(themeQuery, () => draw(backdropReducedMotion() ? 0 : lastTimeMs));
  listenForChange(motionQuery, () => {
    if (backdropReducedMotion()) {
      stop();
      draw(0);
    } else start();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else if (backdropReducedMotion()) draw(0);
    else start();
  });
  window.addEventListener('pagehide', stop);
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    stop();
    root.classList.remove('is-shader');
  }, false);

  root.classList.add('is-shader');
  syncSize();
  draw(0);
  if (!backdropReducedMotion()) start();
  window.__emberstageBackdrop = {
    start,
    stop,
    draw,
    get sourceSha256() {
      return activeTheme() === 'dark' ? ANIMATION_33_SOURCE_SHA256 : ANIMATION_258_SOURCE_SHA256;
    },
    maxEdge: BACKDROP_MAX_EDGE
  };
}

document.addEventListener('DOMContentLoaded', mountPortalBackdrop);
