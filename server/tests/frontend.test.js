import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appJsPath = path.resolve(__dirname, '../public/app.js');
const dockPath = path.resolve(__dirname, '../../streaming_dock.html');
const siteIndexPath = path.resolve(__dirname, '../../site/index.html');
const portalHtmlPath = path.resolve(__dirname, '../public/app.html');

// Helper to create a fully featured mock DOM element
function createMockElement(tag, id = '') {
  const el = {
    tagName: tag.toUpperCase(),
    id: id,
    className: '',
    value: '',
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: { display: 'none' },
    classList: {
      add: () => {},
      remove: () => {},
      toggle: () => {},
      contains: () => false
    },
    setAttribute: () => {},
    removeAttribute: () => {},
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    listeners: {},
    addEventListener(event, cb) {
      this.listeners[event] = cb;
    },
    dispatchEvent(event) {
      if (this.listeners[event.type]) {
        this.listeners[event.type](event);
      }
    },
    children: [],
    appendChild(child) {
      el.children.push(child);
    }
  };
  return el;
}

// Helper to create a minimal browser DOM environment in VM
function createMockDOM() {
  const store = {};
  const elements = {};

  const document = {
    cookie: '',
    visibilityState: 'visible',
    documentElement: createMockElement('html'),
    getElementById(id) {
      if (!elements[id]) {
        elements[id] = createMockElement('div', id);
      }
      return elements[id];
    },
    addEventListener(event, cb) {
      if (!elements['document']) {
        elements['document'] = { listeners: {} };
      }
      elements['document'].listeners[event] = cb;
    },
    createElement(tag) {
      return createMockElement(tag);
    },
    createTextNode(text) {
      return { textContent: text, type: 'text' };
    },
    activeElement: null,
    querySelectorAll() { return []; }
  };

  const window = {
    addEventListener(event, cb) {
      if (!elements['window']) {
        elements['window'] = { listeners: {} };
      }
      elements['window'].listeners[event] = cb;
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    history: {
      replaceState(_state, _title, url) {
        const hash = String(url || '').indexOf('#');
        window.location.hash = hash >= 0 ? String(url).slice(hash) : '';
      }
    },
    location: { href: '', hash: '', pathname: '/app', search: '' }
  };

  const localStorage = {
    getItem(key) { return store[key] || null; },
    setItem(key, val) { store[key] = String(val); },
    removeItem(key) { delete store[key]; }
  };

  return {
    document,
    window,
    localStorage,
    sessionStorage: localStorage,
    elements,
    store
  };
}

test('frontend: revoked devices are absent from the paired list and encoder choices', () => {
  const { document, window, localStorage, elements } = createMockDOM();
  const context = vm.createContext({
    document, window, localStorage, sessionStorage: localStorage, location: window.location,
    AbortController, console, URL, URLSearchParams,
    clearTimeout() {}, setTimeout() {}, setInterval() {},
    fetch: async () => ({ ok: true, text: async () => '{}' })
  });
  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  const portal = vm.runInContext('({ state, applyWorkspaceSetup, reconcileSelectedDevice, renderDevicesPanel, encoderDeviceOptions })', context);
  const devices = [
    { id: 'revoked-device', name: 'Revoked desk', status: 'revoked' },
    { id: 'pending-device', name: 'Pending desk', status: 'pending' },
    { id: 'active-device', name: 'Active desk', status: 'active' }
  ];
  const payload = { devices, stream: null, destinations: [] };
  portal.state.selectedDeviceId = 'revoked-device';
  portal.applyWorkspaceSetup(payload, { providers: {} });
  portal.reconcileSelectedDevice();
  portal.renderDevicesPanel();
  assert.equal(portal.state.selectedDeviceId, 'active-device');
  assert.doesNotMatch(elements['devices-panel'].innerHTML, /Revoked desk|revoked-device/);
  assert.match(elements['devices-panel'].innerHTML, /Pending desk/);
  assert.match(elements['devices-panel'].innerHTML, /Active desk/);
  assert.doesNotMatch(elements['devices-panel'].innerHTML, /pairing-card|pairing-code-form|Generate code/);
  assert.match(elements['devices-panel'].innerHTML, /data-action="rotate-ingest-key" data-device-id="pending-device" disabled/);
  assert.doesNotMatch(portal.encoderDeviceOptions(), /revoked-device/);
  assert.equal(payload.devices, devices, 'filtering does not alter the API records');
  assert.equal(payload.devices.length, 3);
  portal.applyWorkspaceSetup({ devices: [devices[0]], stream: null }, {});
  portal.reconcileSelectedDevice();
  portal.renderDevicesPanel();
  assert.equal(portal.state.selectedDeviceId, '');
  assert.match(elements['devices-panel'].innerHTML, /No devices paired yet/);
  assert.equal(portal.encoderDeviceOptions().trim(), '');
});

test('frontend: billing hides setup diagnostics without changing entitlement or enabling payments', () => {
  const { document, window, localStorage, elements } = createMockDOM();
  const context = vm.createContext({
    document, window, localStorage, sessionStorage: localStorage, location: window.location,
    AbortController, console, URL, URLSearchParams,
    clearTimeout() {}, setTimeout() {}, setInterval() {},
    fetch: async () => ({ ok: true, text: async () => '{}' })
  });
  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  const portal = vm.runInContext('({ state, renderSubscriptionPanel, billingCheckoutReason })', context);
  portal.state.activeWorkspace = { id: 'fixture-workspace', name: 'Fixture workspace' };
  portal.state.activeWorkspaceRole = 'owner';
  const billing = {
    checkoutAvailable: false, mode: 'unconfigured',
    checkoutUnavailableReason: 'Paystack NGN billing is not configured.',
    plan: { name: 'Emberstage Pro', amount: 300000, currency: 'NGN', interval: 'monthly',
      maxDevices: 3, maxDestinations: 3, maxActiveBroadcasts: 1 },
    entitlement: { plan: 'pro', paidUntil: '2027-11-25T15:03:00Z', canStream: true,
      maxDevices: 3, maxDestinations: 3, maxActiveBroadcasts: 1 },
    subscription: { status: 'active', manageAvailable: false }
  };
  portal.state.billing.workspace = billing;
  const before = JSON.stringify(billing);
  portal.renderSubscriptionPanel();
  const html = elements['subscription-panel'].innerHTML;
  assert.doesNotMatch(html, /Paystack|Checkout mode|not configured|Live keys/);
  assert.match(html, /Billing is temporarily unavailable/);
  assert.match(html, /Emberstage Pro/);
  assert.match(html, /2027/);
  assert.match(html, /data-action="billing-checkout" disabled>Pro is active/);
  assert.match(html, /data-action="billing-portal" disabled>Manage subscription/);
  assert.equal(portal.billingCheckoutReason(), 'Billing is temporarily unavailable.');
  assert.equal(JSON.stringify(billing), before, 'display cleanup must not change server billing data');
  billing.checkoutAvailable = true;
  assert.equal(portal.billingCheckoutReason(), '');
});

test('frontend: getSelectedBroadcastForTarget prioritization and logout secrets cleanup', async () => {
  const { document, window, localStorage, elements } = createMockDOM();
  const context = vm.createContext({
    document,
    window,
    localStorage,
    sessionStorage: localStorage,
    location: window.location,
    AbortController,
    clearTimeout: () => {},
    console,
    setTimeout: () => {},
    setInterval: () => {},
    URL,
    URLSearchParams,
    fetch: async () => ({ ok: true, text: async () => '{}' })
  });

  const appJsCode = fs.readFileSync(appJsPath, 'utf8');
  try {
    vm.runInContext(appJsCode, context);
  } catch (err) {
    console.error('ERROR during runInContext of app.js:', err);
    throw err;
  }

  // Retrieve the lexically scoped references
  let state, getSelectedBroadcastForTarget, setupEventListeners;
  try {
    state = vm.runInContext("state", context);
    getSelectedBroadcastForTarget = vm.runInContext("getSelectedBroadcastForTarget", context);
    setupEventListeners = vm.runInContext("setupEventListeners", context);
  } catch (err) {
    console.error('ERROR during variable retrieval:', err);
    throw err;
  }

  // Initial state check
  assert.equal(state.user, null);

  // Mock workspace targets
  state.activeWorkspaceId = 'ws-123';
  state.youtubeBroadcastSelections['target-1'] = 'b-selected';
  state.youtubeBroadcasts['target-1'] = [
    { id: 'b-selected', title: 'Selected Broadcast Title' },
    { id: 'b-other', title: 'Other Broadcast' }
  ];
  state.setup.destinations = [
    {
      id: 'target-1',
      broadcast: { id: 'b-dest', title: 'Destination Broadcast Title' }
    }
  ];

  // Test priority: selection first
  const selected = getSelectedBroadcastForTarget('target-1');
  assert.ok(selected);
  assert.equal(selected.id, 'b-selected');
  assert.equal(selected.title, 'Selected Broadcast Title');

  // Test fallback: no selection, returns destination broadcast
  delete state.youtubeBroadcastSelections['target-1'];
  const fallback = getSelectedBroadcastForTarget('target-1');
  assert.ok(fallback);
  assert.equal(fallback.id, 'b-dest');
  assert.equal(fallback.title, 'Destination Broadcast Title');

  // Run setupEventListeners to register listeners on our mock elements
  setupEventListeners();

  const logoutBtn = elements['logout-btn'];
  assert.ok(logoutBtn);
  const logoutListener = logoutBtn.listeners['click'];
  assert.ok(logoutListener);

  // Test logout clears all secrets and draft states
  state.user = { id: 'user-1' };
  state.drafts.customTarget.stream_key = 'super_secret_stream_key';
  assert.equal(state.drafts.customTarget.stream_key, 'super_secret_stream_key');

  // Call logout asynchronously
  context.showView = () => {};
  await logoutListener();

  assert.equal(state.user, null);
  assert.equal(state.drafts.customTarget.stream_key, '');
  assert.equal(state.activeWorkspaceId, null);
});

test('frontend: billing fails closed without server entitlements and never offers a second active checkout', async () => {
  const dom = createMockDOM();
  let requests = 0;
  const context = vm.createContext({ ...dom, location: dom.window.location, sessionStorage: dom.sessionStorage || dom.localStorage, AbortController, clearTimeout: () => {}, console, URL, URLSearchParams,
    setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => {},
    fetch: async () => { requests++; return { ok: true, text: async () => '{}' }; }
  });
  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  vm.runInContext(`state.activeWorkspace = { id: 'ws', name: 'Studio', stripe_status: 'active', stripe_customer_id: 'legacy', max_devices: 99 };
    state.activeWorkspaceId = 'ws'; state.activeWorkspaceRole = 'owner';`, context);
  assert.equal(vm.runInContext('getWorkspaceEntitlement().canStream', context), false);
  assert.equal(vm.runInContext('getWorkspaceEntitlement().maxDevices', context), 0);
  assert.equal(vm.runInContext('getWorkspaceSubscription().manageAvailable', context), false);
  await vm.runInContext('handleBillingCheckout()', context);
  assert.equal(requests, 0);
  vm.runInContext(`state.billing.workspace = { checkoutAvailable: true, mode: 'test', plan: { amount: 300000, currency: 'NGN', interval: 'monthly', maxDevices: 3, maxDestinations: 3, maxActiveBroadcasts: 1 },
    entitlement: { plan: 'pro', canStream: true, maxDevices: 3, maxDestinations: 3, maxActiveBroadcasts: 1 }, subscription: { status: 'active', manageAvailable: true } }; renderSubscriptionPanel();`, context);
  assert.match(dom.elements['subscription-panel'].innerHTML, /data-action="billing-checkout" disabled>Pro is active/);
  await vm.runInContext('handleBillingCheckout()', context);
  assert.equal(requests, 0);
  vm.runInContext(`state.activeWorkspaceRole = 'operator'; renderSubscriptionPanel();`, context);
  assert.match(dom.elements['subscription-panel'].innerHTML, /data-action="billing-portal" disabled/);
  await vm.runInContext('handleBillingPortal()', context);
  assert.equal(requests, 0);
});

test('frontend: verified expired payment does not falsely announce active Pro', async () => {
  const dom = createMockDOM();
  const context = vm.createContext({ ...dom, location: dom.window.location, sessionStorage: dom.sessionStorage || dom.localStorage, AbortController, clearTimeout: () => {}, console, URL, URLSearchParams,
    setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => {},
    fetch: async () => ({ ok: true, text: async () => JSON.stringify({ verified: true, entitlement: { canStream: false } }) })
  });
  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  vm.runInContext(`loadWorkspaceData = async () => {}; state.activeWorkspaceId = 'ws';
    state.billing.returnFlow = { workspaceId: 'ws', reference: 'old-payment', attempts: 0 };`, context);
  await vm.runInContext('verifyBillingReturn()', context);
  assert.equal(vm.runInContext('state.ui.statuses.billing.type', context), 'warning');
  assert.doesNotMatch(vm.runInContext('state.ui.statuses.billing.message', context), /Pro access is active/);
});

test('frontend: compact auth modes preserve workspace fields and disable unavailable account controls', () => {
  const { document, window, localStorage } = createMockDOM();
  const context = vm.createContext({ document, window, localStorage, sessionStorage: localStorage, location: window.location, AbortController, clearTimeout: () => {}, console, URL, URLSearchParams });
  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  const auth0 = document.getElementById('auth0-auth-button');
  const google = document.getElementById('google-auth-button');
  auth0.hidden = true;
  google.hidden = true;

  vm.runInContext('renderAuthView()', context);
  assert.equal(document.getElementById('auth-title').textContent, 'Welcome back');
  assert.equal(document.getElementById('workspace-group').style.display, 'none');
  assert.equal(document.getElementById('auth-methods').hidden, false);
  assert.equal(document.getElementById('auth-divider').hidden, false);
  const authHtml = fs.readFileSync(appJsPath.replace('app.js', 'app.html'), 'utf8');
  assert.doesNotMatch(authHtml, /id="twitch-auth-button"/);
  for (const provider of ['google', 'facebook']) {
    assert.equal(document.getElementById(`${provider}-auth-button`).disabled, true);
    assert.match(document.getElementById(`${provider}-auth-reason`).textContent, /unavailable/);
  }

  vm.runInContext('state.isRegisterMode = true; renderAuthView()', context);
  assert.equal(document.getElementById('workspace-group').style.display, 'block');
  assert.equal(document.getElementById('auth-submit-btn').textContent, 'Create workspace');

  auth0.hidden = false;
  auth0.style.display = '';
  vm.runInContext('updateAuthMethodsVisibility()', context);
  assert.equal(document.getElementById('auth-methods').hidden, false);
  assert.equal(document.getElementById('auth-divider').hidden, false);
  auth0.style.display = 'none';
  vm.runInContext('updateAuthMethodsVisibility()', context);
  assert.equal(document.getElementById('auth-methods').hidden, false);
  assert.equal(document.getElementById('auth-divider').hidden, false);
  vm.runInContext('state.user = { emailVerificationRequired: true }; renderAuthView()', context);
  assert.equal(document.getElementById('auth-methods').hidden, true);
  assert.equal(document.getElementById('auth-divider').hidden, true);
});

test('frontend: magic link, OTP and two-factor panels use semantic single-code inputs and config gates', () => {
  const { document, window, localStorage } = createMockDOM();
  const context = vm.createContext({ document, window, localStorage, sessionStorage: localStorage, location: window.location, AbortController, clearTimeout: () => {}, console, URL, URLSearchParams });
  const html = fs.readFileSync(appJsPath.replace('app.js', 'app.html'), 'utf8');
  assert.match(html, /id="auth-otp-code"[^>]*inputmode="numeric"[^>]*autocomplete="one-time-code"[^>]*maxlength="6"/);
  assert.match(html, /id="auth-two-factor-code"[^>]*inputmode="text"[^>]*maxlength="32"/);
  assert.match(html, /id="auth-turnstile-slot"[^>]*hidden/);
  assert.match(html, /id="magic-link-auth-button"[^>]*hidden/);

  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  vm.runInContext("authFeatureConfig = { magicLink: true, captcha: true }; renderAuthView()", context);
  assert.equal(document.getElementById('magic-link-auth-button').hidden, false);
  assert.equal(document.getElementById('auth-turnstile-slot').hidden, false);

  vm.runInContext("authFlow = { mode: 'otp', email: 'owner@example.invalid', methods: ['email-otp'] }; renderAuthView()", context);
  assert.equal(vm.runInContext('authCardMode()', context), 'otp');
  assert.equal(document.getElementById('auth-otp-panel').hidden, false);
  assert.equal(document.getElementById('auth-form').hidden, true);
  assert.equal(document.getElementById('auth-methods').hidden, true);

  vm.runInContext("authFeatureConfig = { twoFactor: false }; authFlow = { mode: 'two-factor', email: 'owner@example.invalid', methods: ['totp'] }; renderAuthView()", context);
  assert.equal(vm.runInContext('authCardMode()', context), 'two-factor');
  assert.equal(document.getElementById('auth-two-factor-panel').hidden, false);
  assert.equal(document.getElementById('auth-otp-panel').hidden, true);

  vm.runInContext('resetAuthFlow(); renderAuthView()', context);
  assert.equal(vm.runInContext('authCardMode()', context), 'signin');
  assert.equal(document.getElementById('auth-form').hidden, false);
});

test('frontend: isUserInteracting checks and thumbnail constraints', () => {
  const { document, window, localStorage } = createMockDOM();
  const context = vm.createContext({
    document,
    window,
    localStorage,
    sessionStorage: localStorage,
    location: window.location,
    AbortController,
    clearTimeout: () => {},
    console,
    setTimeout: () => {},
    setInterval: () => {},
    URL,
    URLSearchParams
  });

  const appJsCode = fs.readFileSync(appJsPath, 'utf8');
  try {
    vm.runInContext(appJsCode, context);
  } catch (err) {
    console.error('ERROR during runInContext of app.js (test 2):', err);
    throw err;
  }

  const state = vm.runInContext("state", context);
  const isUserInteracting = vm.runInContext("isUserInteracting", context);
  const handleUploadThumbnail = vm.runInContext("handleUploadThumbnail", context);

  // 1. User interaction check when no inputs are focused
  document.activeElement = null;
  assert.equal(isUserInteracting(), false);

  // 2. User interaction check when an input is focused
  document.activeElement = { tagName: 'INPUT' };
  assert.equal(isUserInteracting(), true);

  // 3. User interaction check when a thumbnail is selected
  document.activeElement = null;
  state.youtubeThumbnailFiles['target-1'] = { name: 'test.png', size: 5000 };
  assert.equal(isUserInteracting(), true);

  // 4. Thumbnail validation mock
  let alertType = null;
  let alertMsg = null;
  context.setStatus = (section, type, msg) => {
    alertType = type;
    alertMsg = msg;
  };
  context.renderYouTubeStudio = () => {};

  // Mock valid file
  state.youtubeThumbnailFiles['target-1'] = {
    name: 'test.png',
    type: 'image/png',
    size: 1.5 * 1024 * 1024
  };
  handleUploadThumbnail('target-1');
  assert.notEqual(alertType, 'danger');

  // Mock invalid type
  state.youtubeThumbnailFiles['target-1'] = {
    name: 'test.gif',
    type: 'image/gif',
    size: 500
  };
  handleUploadThumbnail('target-1');
  assert.equal(alertType, 'danger');
  assert.ok(alertMsg.includes('must be a JPEG or PNG'));

  // Mock oversize file (2.5MB)
  state.youtubeThumbnailFiles['target-1'] = {
    name: 'test.png',
    type: 'image/png',
    size: 2.5 * 1024 * 1024
  };
  handleUploadThumbnail('target-1');
  assert.equal(alertType, 'danger');
  assert.ok(alertMsg.includes('under 2MB'));
});

test('frontend: setActiveView updates hash and view state', () => {
  const { document, window, localStorage } = createMockDOM();
  const sections = [
    { dataset: { view: 'overview' }, hidden: false },
    { dataset: { view: 'broadcasts' }, hidden: true },
    { dataset: { view: 'devices' }, hidden: true },
    { dataset: { view: 'workspace' }, hidden: true }
  ];
  const navButtons = [
    { dataset: { view: 'overview' }, classList: { toggle() {} }, setAttribute() {} },
    { dataset: { view: 'broadcasts' }, classList: { toggle() {} }, setAttribute() {} },
    { dataset: { view: 'devices' }, classList: { toggle() {} }, setAttribute() {} },
    { dataset: { view: 'workspace' }, classList: { toggle() {} }, setAttribute() {} }
  ];
  document.querySelectorAll = (selector) => {
    if (selector === '.portal-view') return sections;
    if (selector === '[data-action="open-view"]') return navButtons;
    return [];
  };

  const context = vm.createContext({
    document,
    window,
    localStorage,
    sessionStorage: localStorage,
    location: window.location,
    AbortController,
    clearTimeout: () => {},
    console,
    setTimeout: () => {},
    setInterval: () => {},
    URL,
    URLSearchParams
  });

  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  vm.runInContext("setActiveView('devices')", context);

  assert.equal(window.location.hash, '#devices');
  assert.equal(sections[0].hidden, true);
  assert.equal(sections[2].hidden, false);
  assert.equal(document.getElementById('view-title').textContent, 'Devices');
});

test('streaming_dock: token refresh race safety and renderDestinations safe text nodes', async () => {
  const { document, window, localStorage } = createMockDOM();
  
  // Extract script from HTML
  const htmlContent = fs.readFileSync(dockPath, 'utf8');
  const scriptMatch = htmlContent.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'script tag should be found in streaming_dock.html');
  let scriptContent = scriptMatch[1];

  // Expose internal functions and state for testing by rewriting the script content slightly
  scriptContent = "var testEnv = {};\n" + scriptContent.replace(
    "var state = {",
    "var state = testEnv.state = {"
  ).replace(
    "async function refreshDeviceSession() {",
    "testEnv.refreshDeviceSession = refreshDeviceSession;\nasync function refreshDeviceSession() {"
  );

  let fetchCalls = 0;
  const mockFetch = async (url, options) => {
    fetchCalls++;
    // Simulate latency for token refresh
    await new Promise(resolve => setTimeout(resolve, 50));
    return {
      ok: true,
      text: async () => JSON.stringify({
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token'
      })
    };
  };

  const context = vm.createContext({
    document,
    window,
    localStorage,
    console,
    fetch: mockFetch,
    setTimeout: () => {},
    setInterval: () => {},
    URL,
    URLSearchParams
  });

  try {
    vm.runInContext(scriptContent, context);
  } catch (err) {
    // Expected initialization might complete partially; retrieve testEnv regardless
  }

  // Retrieve testEnv where we exposed internal state and functions
  const testEnv = vm.runInContext("testEnv", context);
  const state = testEnv.state;
  const refreshDeviceSession = testEnv.refreshDeviceSession;

  // Initialize session state
  state.session = {
    baseUrl: 'http://localhost:3000',
    accessToken: 'expired-token',
    refreshToken: 'valid-refresh-token'
  };

  // Trigger concurrent refreshes
  const p1 = refreshDeviceSession();
  const p2 = refreshDeviceSession();
  const p3 = refreshDeviceSession();

  const [t1, t2, t3] = await Promise.all([p1, p2, p3]);

  // Assert single fetch call and equal tokens returned (race-safe lock)
  assert.equal(fetchCalls, 1);
  assert.equal(t1, 'new-access-token');
  assert.equal(t2, 'new-access-token');
  assert.equal(t3, 'new-access-token');

  // Verify that renderDestinations script handles untrusted broadcast.title securely (does not use innerHTML)
  // Let's inspect the code of renderDestinations inside scriptContent directly
  assert.ok(!scriptContent.includes('broadcast.innerHTML ='), 'Should not contain dangerous assignment to innerHTML');
});

test('frontend copy separates destination permission from encoder and broadcast state', () => {
  const appJsCode = fs.readFileSync(appJsPath, 'utf8');
  const dockHtml = fs.readFileSync(dockPath, 'utf8');

  assert.ok(appJsCode.includes('Automatic go-live enabled for this destination.'));
  assert.ok(appJsCode.includes('Permission does not mean the broadcast is ready or live.'));
  assert.ok(!appJsCode.includes('Go Live on YouTube'));

  assert.ok(dockHtml.includes('Portal controls approval.'));
  assert.ok(dockHtml.includes('No approved channels'));
  assert.ok(dockHtml.includes('Approved channels should join automatically.'));
});

function youtubeCardContext(destination = {}) {
  const dom = createMockDOM();
  const context = vm.createContext({ ...dom, location: dom.window.location, sessionStorage: dom.sessionStorage || dom.localStorage, AbortController, clearTimeout: () => {}, console, URL, URLSearchParams,
    setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => {},
    fetch: async () => ({ ok: true, text: async () => '{}' })
  });
  vm.runInContext(fs.readFileSync(appJsPath, 'utf8'), context);
  const state = vm.runInContext('state', context);
  const target = { id: 'yt-1', provider: 'youtube', name: 'Your channel', selected: true };
  state.providerTargets = [target];
  state.setup.destinations = [{ id: target.id, provider: 'youtube', name: target.name, selected: true, ...destination }];
  const render = () => vm.runInContext('renderProviderTargetRow(state.providerTargets[0])', context);
  return { context, state, target, render, dom };
}

function youtubeModalContext(destination = {}) {
  const { context, state, target } = youtubeCardContext({ connected: true, status: 'setup-required', ...destination });
  const statusNode = { className: '', textContent: '', hidden: true, attrs: {}, setAttribute(key, value) { this.attrs[key] = value; } };
  let modalForm;
  let submit;
  const content = { innerHTML: '', querySelector(selector) {
    if (selector === '#channel-modal-status') return statusNode;
    if (selector === 'form[data-target-id]' || selector === '#modal-youtube-create-form') return modalForm;
    if (selector === '#modal-youtube-create-form button[type="submit"]') return submit;
    return null;
  } };
  context.document.getElementById = (id) => id === 'portal-modal-content' ? content : null;
  context.renderYouTubeStudio = () => {};
  context.setBusy = () => {};
  context.FormData = class {
    constructor(form) { this.values = form.data || {}; }
    get(key) { return this.values[key] ?? null; }
  };
  state.activeWorkspaceId = 'ws_modal_test';
  state.selectedYoutubeTargetId = target.id;
  state.ui.modal.open = true;
  submit = { disabled: false, textContent: 'Create & select' };
  modalForm = { id: 'modal-youtube-create-form', dataset: { targetId: target.id }, data: {
    title: 'Sunday service', description: 'Test details', privacyStatus: 'private', latencyPreference: 'normal', scheduledStartTime: ''
  }, elements: [], querySelector: () => submit };
  const form = modalForm;
  context.form = form;
  return { context, state, target, content, statusNode, submit, form };
}

test('YouTube modal definite create failure keeps its dialog and entries for retry', async () => {
  const { context, state, statusNode, submit, form } = youtubeModalContext();
  let requests = 0;
  context.apiCall = async () => { requests++; throw Object.assign(new Error('AUTH_REQUEST_FAILED'), { status: 400 }); };
  const outcome = await vm.runInContext('submitModalYoutubeCreate(form)', context);

  assert.equal(outcome.status, 'rejected');
  assert.equal(state.ui.modal.open, true);
  assert.equal(form.data.title, 'Sunday service');
  assert.equal(requests, 1);
  assert.match(statusNode.textContent, /did not create the broadcast/i);
  assert.equal(submit.disabled, false);
});

test('YouTube create refresh failure blocks duplicate creation until reconciliation', async () => {
  const { context, state, statusNode, submit, form } = youtubeModalContext();
  let creates = 0;
  context.apiCall = async (method, path) => {
    if (method === 'POST' && path.endsWith('/broadcasts')) { creates++; return { broadcast: { id: 'broadcast-new' } }; }
    throw new Error('unexpected request');
  };
  context.refreshWorkspaceAfterMutation = async () => false;
  context.ensureYoutubeBroadcasts = async () => ({ ok: false, broadcasts: [] });

  const first = await vm.runInContext('submitModalYoutubeCreate(form)', context);
  assert.equal(first.status, 'refresh_failed');
  assert.equal(state.ui.modal.open, true);
  assert.equal(state.youtubeCreateNeedsRefresh['yt-1'].broadcastId, 'broadcast-new');
  assert.match(statusNode.textContent, /avoid creating a duplicate/i);
  assert.equal(submit.disabled, true);

  const retry = await vm.runInContext('submitModalYoutubeCreate(form)', context);
  assert.equal(retry.status, 'unknown');
  assert.equal(creates, 1, 'no second create request is sent before reconciliation');
});

test('YouTube modal refresh enables creation again after an earlier list-load failure', async () => {
  const { context, state, statusNode, submit } = youtubeModalContext();
  state.youtubeListRefreshRequired['yt-1'] = true;
  submit.disabled = true;
  submit.textContent = 'Refresh before retrying';
  context.ensureYoutubeBroadcasts = async () => {
    delete state.youtubeListRefreshRequired['yt-1'];
    return { ok: true, broadcasts: [] };
  };
  context.button = { dataset: { targetId: 'yt-1' } };
  await vm.runInContext('handleModalRefreshBroadcasts(button)', context);
  assert.equal(submit.disabled, false);
  assert.equal(submit.textContent, 'Create & select');
  assert.match(statusNode.textContent, /list refreshed/i);
});

test('YouTube modal selection and update failures leave the modal open', async () => {
  const { context, state, statusNode, form } = youtubeModalContext();
  let closeCount = 0;
  context.closeModal = () => { closeCount++; state.ui.modal.open = false; };
  context.apiCall = async () => { throw Object.assign(new Error('AUTH_REQUEST_FAILED'), { status: 409 }); };

  const selectForm = { id: 'modal-youtube-select-form', dataset: { targetId: 'yt-1' }, data: { broadcastId: 'broadcast-1' },
    elements: [], querySelector: () => ({ disabled: false, textContent: '' }) };
  const selection = await vm.runInContext('submitModalYoutubeSelect(selectForm)', Object.assign(context, { selectForm }));
  assert.equal(selection.status, 'rejected');
  assert.equal(state.ui.modal.open, true);
  assert.equal(closeCount, 0);
  assert.match(statusNode.textContent, /selection was not saved/i);

  state.youtubeBroadcasts['yt-1'] = [{ id: 'broadcast-1', title: 'Service', privacyStatus: 'private', latencyPreference: 'normal' }];
  state.youtubeBroadcastSelections['yt-1'] = 'broadcast-1';
  const updateForm = { id: 'modal-youtube-update-form', dataset: { targetId: 'yt-1' }, data: { title: 'Edited service', description: '', privacyStatus: 'private', latencyPreference: 'normal' },
    elements: [], querySelector: () => ({ disabled: false, textContent: '' }) };
  const update = await vm.runInContext('submitModalYoutubeUpdate(updateForm)', Object.assign(context, { updateForm }));
  assert.equal(update.status, 'rejected');
  assert.equal(state.ui.modal.open, true);
  assert.equal(closeCount, 0);
  assert.match(statusNode.textContent, /did not save the details/i);
  assert.equal(updateForm.data.title, 'Edited service');
});

test('YouTube channel modal create and update latency options render from the shared list', () => {
  const { context } = youtubeCardContext();
  const createOptions = vm.runInContext('channelModalLatencyOptions()', context);
  const updateOptions = vm.runInContext('channelModalUpdateOptions({ privacyStatus: "public", latencyPreference: "low" })', context);

  assert.match(createOptions, /value="normal"/);
  assert.match(createOptions, /value="low"/);
  assert.match(createOptions, /value="ultraLow"/);
  assert.match(updateOptions.privacy, /value="public" selected/);
  assert.match(updateOptions.latency, /value="low" selected/);
});

test('account sessions use nested Better Auth data without serializing session tokens into HTML', async () => {
  const { context } = youtubeCardContext();
  const authHtml = fs.readFileSync(appJsPath.replace('app.js', 'app.html'), 'utf8');
  const host = { innerHTML: '' };
  const sessionToken = 'synthetic-session-token-never-in-markup';
  const sessions = [{
    session: { id: 'session-id', token: sessionToken, userAgent: 'Synthetic browser', createdAt: '2026-12-03T10:00:00.000Z', expiresAt: '2026-12-04T10:00:00.000Z' },
    user: { id: 'u_fixture', email: 'owner@example.invalid' }
  }];
  const requests = [];
  context.document.getElementById = (id) => id === 'auth-security-panel' ? host : null;
  context.apiCall = async (method, path, body) => {
    requests.push({ method, path, body });
    return path.endsWith('/list') ? sessions : { success: true };
  };
  await vm.runInContext('renderAuthSecurityPanel()', context);
  assert.match(host.innerHTML, /owner@example\.invalid/);
  assert.match(host.innerHTML, /Session created:/);
  assert.match(host.innerHTML, /Browser information: Synthetic browser/);
  assert.doesNotMatch(host.innerHTML, /synthetic-session-token-never-in-markup/);
  assert.doesNotMatch(host.innerHTML, /Set up two-factor|Turn off two-factor/);
  assert.match(authHtml, /id="auth-security-title">Account sessions<\/h3>/);
  assert.doesNotMatch(authHtml, /Two-factor and sessions/);

  let confirmation;
  context.openConfirmModal = async (options) => { confirmation = options; return true; };
  context.init = async () => {};
  await vm.runInContext('handleAuthSessionRevoke({ dataset: { sessionIndex: "0" } })', context);
  assert.match(confirmation.title, /Revoke this session/);
  const revoke = requests.find((request) => request.path.endsWith('/revoke'));
  assert.equal(revoke.body.sessionToken, sessionToken);
  assert.equal(revoke.body.sessionId, undefined);
});

test('existing two-factor backup challenge sends its code using Better Auth’s code field', async () => {
  const { context, dom } = youtubeCardContext();
  const input = dom.document.getElementById('auth-two-factor-code');
  input.value = 'Abcde-12345';
  let request;
  context.apiCall = async (...args) => { request = args; return { success: true }; };
  context.afterAuthSuccess = async () => {};
  await vm.runInContext('handleTwoFactorVerify(true)', context);
  assert.equal(request[1], '/api/auth/two-factor/verify-backup-code');
  assert.deepEqual(JSON.parse(JSON.stringify(request[2])), { code: 'Abcde-12345' });
});

test('All provider targets share the compact card without unsupported planner actions', () => {
  for (const provider of ['facebook', 'twitch', 'custom']) {
    const { target, state, render } = youtubeCardContext({ delivery: null });
    target.provider = provider;
    state.setup.destinations[0].provider = provider;
    const html = render();
    assert.match(html, /channel-card youtube-channel-card/);
    assert.match(html, /youtube-card-head/);
    assert.match(html, /Auto go-live/);
    assert.match(html, /Live status unavailable/);
    assert.match(html, /Automatic go-live enabled for this destination\./);
    if (provider === 'facebook') {
      assert.match(html, /data-action="open-channel-modal" data-provider="facebook" data-target-id="yt-1">Edit<\/button>/);
      assert.doesNotMatch(html, /Plan<|data-view="broadcasts"|Choose a broadcast|Connected and ready|Unknown|OBS/);
    } else {
      assert.doesNotMatch(html, /Plan<|Edit<|data-view="broadcasts"|Choose a broadcast|Connected and ready|Unknown|OBS/);
    }
    assert.match(html, /data-action="toggle-provider-target" data-target-id="yt-1"/);
    if (provider === 'facebook') assert.match(html, /#1877F2/);
    if (provider === 'twitch') assert.match(html, /#9146FF/);
    if (provider === 'custom') assert.match(html, /provider-badge/);
  }
});

test('Non-YouTube card preserves setup, selection, reconnect and busy gates', () => {
  const { context, target, state, render } = youtubeCardContext({ ready: false, status: 'setup-required', detail: 'Finish provider setup.' });
  target.provider = 'twitch';
  state.setup.destinations[0].provider = 'twitch';
  assert.match(render(), /Setup required/);
  assert.match(render(), /Finish provider setup\./);
  assert.doesNotMatch(render(), /Choose a broadcast/);
  target.selected = false;
  assert.match(render(), /Automatic go-live off/);
  assert.doesNotMatch(render(), /checked|Automatic go-live enabled/);
  state.setup.destinations[0].connected = false;
  assert.match(render(), /Connection needs attention/);
  vm.runInContext('setBusy("toggle-target-yt-1", true)', context);
  assert.match(render().match(/<input[^>]+>/)[0], /disabled/);
});

test('Facebook card retains provider privacy details without treating broadcast metadata as live', () => {
  const { target, state, render } = youtubeCardContext({ detail: 'Privacy is Only Me.', broadcast: { title: 'Service <script>', lifeCycleStatus: 'live', privacyStatus: 'private' } });
  target.provider = 'facebook';
  target.name = 'Personal Profile';
  state.setup.destinations[0].provider = 'facebook';
  assert.match(render(), /Privacy is Only Me\./);
  assert.match(render(), /Selected broadcast: Service &lt;script&gt; · Private · Live/);
  assert.match(render(), /Live status unavailable/);
  assert.doesNotMatch(render(), /<strong>Broadcast Live<|<script>|Plan</);
  assert.match(render(), /data-action="open-channel-modal" data-provider="facebook" data-target-id="yt-1">Edit<\/button>/);
  state.setup.destinations[0].detail = '';
  assert.match(render(), /Personal Profile broadcasts default to Only Me until Facebook privacy is changed there\./);
});

test('Generic provider names, IDs and details are escaped', () => {
  const { target, state, render } = youtubeCardContext();
  target.provider = '<custom>';
  target.name = '<img src=x>';
  target.id = 'custom" onclick="bad';
  state.setup.destinations[0].id = target.id;
  assert.match(render(), /&lt;img src=x&gt;/);
  assert.match(render(), /&lt;Custom&gt;/);
  assert.match(render(), /custom&quot; onclick=&quot;bad/);
  assert.doesNotMatch(render(), /<img|<custom>/);
});

test('YouTube card: current connected destination requires a broadcast, not invented telemetry', () => {
  const styles = fs.readFileSync(path.join(path.dirname(appJsPath), 'app.css'), 'utf8');
  const cardStyles = styles.match(/\.destination-list \.channel-card\.youtube-channel-card \{([^}]*)\}/)[1];
  assert.match(cardStyles, /align-items: stretch;/, 'Header toggle and Plan footer must stretch to the right edge');
  const { render } = youtubeCardContext({ connected: true, ready: false, status: 'setup-required', detail: 'YouTube broadcast selection or creation is required.', broadcast: null, delivery: null });
  const html = render();
  assert.match(html, /Choose a broadcast/);
  assert.match(html, /Select or create a broadcast to finish setup\./);
  assert.match(html, /Automatic go-live enabled for this destination\./);
  assert.match(html, /data-action="open-channel-modal" data-provider="youtube" data-target-id="yt-1">Choose broadcast<\/button>/);
  assert.match(html, /viewBox="0 0 28 20".*fill="#FF0000"/);
  assert.match(html, /<span>Auto go-live<\/span>/);
  assert.doesNotMatch(html, /OBS|Unknown|Offline|Not streaming|Waiting for encoder|status-chip-success|Live status unavailable/);
  assert.doesNotMatch(html.match(/<input[^>]+>/)[0], /disabled/);
});

test('YouTube card: unknown fallback does not imply connected, ready, receiving or live', () => {
  const { render } = youtubeCardContext({ delivery: { relayState: 'unknown', streamStatus: 'unknown', broadcastStatus: 'unknown' } });
  const html = render();
  assert.match(html, /Live status unavailable/);
  assert.match(html, /No relay update has been reported\./);
  assert.doesNotMatch(html, /Connected|Unknown|Not streaming|Waiting for encoder|Broadcast Live|Receiving Active/);
});

test('YouTube card: reported broadcast, relay and receiving facts remain separate from permission', () => {
  const { state, render } = youtubeCardContext({ delivery: { relayState: 'relaying', streamStatus: 'active', broadcastStatus: 'live' } });
  assert.match(render(), /Broadcast Live/);
  assert.match(render(), /Relay Relaying · Receiving Active · Broadcast Live/);
  state.setup.destinations[0].delivery.broadcastStatus = 'unknown';
  assert.match(render(), /Relay Relaying/);
  assert.doesNotMatch(render(), /Broadcast Live/);
  state.setup.destinations[0].delivery.relayState = 'unknown';
  assert.match(render(), /Receiving Active/);
  state.setup.destinations[0].delivery = null;
  state.setup.destinations[0].broadcast = { title: 'Service', lifeCycleStatus: 'live' };
  assert.match(render(), /Live status unavailable/);
  assert.match(render(), /Selected broadcast: Service · Live/);
  assert.doesNotMatch(render(), /<strong>Broadcast Live<\/strong>/);
});

test('YouTube card: off and explicit reconnect retain selection and modal navigation; setup-required surfaces when off', () => {
  const { target, state, render } = youtubeCardContext({ connected: true });
  target.selected = false;
  assert.match(render(), /Automatic go-live off/);
  assert.match(render(), /Automatic go-live is disabled for this destination\./);
  assert.doesNotMatch(render(), /Automatic go-live enabled|checked/);
  state.setup.destinations[0].status = 'setup-required';
  state.setup.destinations[0].detail = 'YouTube broadcast selection or creation is required.';
  state.setup.destinations[0].broadcast = null;
  assert.match(render(), /Choose a broadcast/);
  state.setup.destinations[0].connected = false;
  target.selected = true;
  assert.match(render(), /Connection needs attention/);
  assert.match(render(), /Open Channels to reconnect\./);
  assert.match(render(), /data-action="open-channel-modal" data-provider="youtube" data-target-id="yt-1">Choose broadcast<\/button>/);
  assert.doesNotMatch(render(), /Offline/);
  assert.doesNotMatch(render().match(/<input[^>]+>/)[0], /disabled/);
});

test('YouTube card: actual broadcast details and target attributes are escaped; missing readiness is not fabricated', () => {
  const { target, state, render } = youtubeCardContext({ broadcast: { title: '<script>bad</script>', privacyStatus: '<private>' } });
  target.name = 'Name <img src=x>';
  target.id = 'yt" onfocus="bad';
  state.setup.destinations[0].id = target.id;
  const html = render();
  assert.match(html, /Name &lt;img src=x&gt;/);
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/);
  assert.match(html, /data-target-id="yt&quot; onfocus=&quot;bad"/);
  assert.match(html, /data-action="open-channel-modal" data-provider="youtube" data-target-id="yt&quot; onfocus=&quot;bad">Edit<\/button>/);
  assert.doesNotMatch(html, /<script>|<img| · Ready/);
  assert.match(html, /Live status unavailable/);
});

test('YouTube card: existing busy/session locks remain, Plan is navigation, server role/entitlement denial survives', async () => {
  const { context, state, render } = youtubeCardContext({ connected: false });
  vm.runInContext('setBusy("toggle-target-yt-1", true)', context);
  assert.match(render().match(/<input[^>]+>/)[0], /disabled/);
  vm.runInContext('setBusy("toggle-target-yt-1", false)', context);
  state.setup.stream = { status: 'reserved' };
  assert.match(render().match(/<input[^>]+>/)[0], /disabled/);
  assert.doesNotMatch(render().match(/<button[^>]+>/)[0], /disabled/);
  assert.doesNotMatch(vm.runInContext('sessionLockCopy()', context), /OBS/);
  state.setup.stream = null;
  const calls = [];
  context.apiCall = async (method, path) => { calls.push({ method, path }); throw new Error('Workspace permission or entitlement denied'); };
  context.renderChannelsPanel = () => {};
  await vm.runInContext('toggleDestinationSelection("yt-1", true)', context);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].path, '/api/workspaces/null/providers/targets/yt-1/select');
  assert.equal(state.ui.statuses.channels.type, 'danger');
  assert.match(state.ui.statuses.channels.message, /permission or entitlement denied/);
  assert.equal(vm.runInContext('isBusy("toggle-target-yt-1")', context), false);
});

test('YouTube card: successful selection removes only its duplicate notice, preserving refresh errors', async () => {
  const { context, state } = youtubeCardContext();
  context.apiCall = async () => ({});
  context.renderChannelsPanel = () => {};
  context.renderApp = () => {};
  context.loadWorkspaceData = async () => {};
  await vm.runInContext('toggleDestinationSelection("yt-1", true)', context);
  assert.equal(state.ui.statuses.channels, undefined);
  context.loadWorkspaceData = async () => vm.runInContext('setStatus("channels", "danger", "Refresh failed")', context);
  await vm.runInContext('toggleDestinationSelection("yt-1", false)', context);
  assert.equal(state.ui.statuses.channels.type, 'danger');
  assert.equal(state.ui.statuses.channels.message, 'Refresh failed');
});

test('frontend branding uses the local mark and exported text wordmark', () => {
  const siteHtml = fs.readFileSync(siteIndexPath, 'utf8');
  const portalHtml = fs.readFileSync(portalHtmlPath, 'utf8');
  const dockHtml = fs.readFileSync(dockPath, 'utf8');

  assert.ok(siteHtml.includes('brand/favicon.svg'));
  assert.ok(siteHtml.includes('brand/emberstage-wordmark.svg'));

  assert.ok(portalHtml.includes('/assets/brand/favicon.svg'));
  assert.ok(portalHtml.includes('/assets/brand/emberstage-logo.svg'));
  assert.match(portalHtml, /class="studio-word">Emberstage<\/span>/);
  assert.ok(!portalHtml.includes('/assets/brand/emberstage-wordmark.svg'), 'portal must not reintroduce the gold image wordmark');

  assert.ok(dockHtml.includes('assets/brand/favicon.svg'));
  assert.ok(dockHtml.includes('assets/brand/emberstage-logo.svg'));
  assert.ok(!dockHtml.includes('assets/brand/emberstage-wordmark.svg'), 'compact dock must not duplicate the wordmark');
});

test('Channel modals and bulk actions: YouTube, Facebook, Custom RTMP, Update titles, Toggle all, and logout cleanup', async () => {
  const { context, state } = youtubeCardContext({ connected: true, status: 'setup-required', detail: 'YouTube broadcast selection or creation is required.', broadcast: null });
  state.providerTargets.push({ id: 'fb-1', provider: 'facebook', name: 'Main Page', selected: false });
  state.setup.destinations.push({ id: 'fb-1', provider: 'facebook', name: 'Main Page', selected: false, connected: true, draftTitle: 'Draft Sunday', draftDescription: 'Desc' });
  state.setup.destinations.push({ id: 'crt-1', type: 'custom_rtmp', provider: 'custom_rtmp', name: 'Backup RTMP', selected: true });
  state.customTargets = [{ id: 'crt-1', name: 'Backup RTMP', stream_url: 'rtmps://ingest.example.invalid/live', selected: true }];

  const modalNode = { style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, querySelector() { return null; } };
  const modalContentNode = { innerHTML: '', querySelector() { return null; } };
  const channelsPanelNode = { innerHTML: '', querySelector() { return null; }, hidden: false, parentElement: null };
  context.document.getElementById = (id) => {
    if (id === 'portal-modal') return modalNode;
    if (id === 'portal-modal-content') return modalContentNode;
    if (id === 'channels-panel') return channelsPanelNode;
    return null;
  };
  context.placeChannelsPanel = () => {};
  context.ensureYoutubeBroadcasts = async () => [];

  vm.runInContext('renderChannelsPanel()', context);
  assert.match(channelsPanelNode.innerHTML, /2 of 3 enabled/);
  assert.match(channelsPanelNode.innerHTML, /data-action="open-bulk-titles-modal"\s*>Update titles<\/button>/);
  assert.match(channelsPanelNode.innerHTML, /data-action="toggle-all-targets"\s*>Turn all on<\/button>/);
  assert.match(channelsPanelNode.innerHTML, /data-action="open-custom-modal" data-target-id="crt-1"/);

  vm.runInContext('openChannelModal("facebook", "fb-1")', context);
  assert.equal(state.ui.modal.open, true);
  assert.match(modalContentNode.innerHTML, /id="modal-facebook-metadata-form"/);
  assert.match(modalContentNode.innerHTML, /Draft Sunday/);

  vm.runInContext('openCustomTargetModal("crt-1")', context);
  assert.match(modalContentNode.innerHTML, /id="modal-custom-target-form"/);
  assert.match(modalContentNode.innerHTML, /Backup RTMP/);

  vm.runInContext('openBulkTitlesModal()', context);
  assert.match(modalContentNode.innerHTML, /id="modal-bulk-titles-form"/);
  assert.match(modalContentNode.innerHTML, /<strong>Your channel<\/strong><span>YouTube<\/span>/);
  assert.match(modalContentNode.innerHTML, /Choose an event first/);
  assert.match(modalContentNode.innerHTML, /data-action="bulk-choose-event" data-target-id="yt-1"/);
  assert.match(modalContentNode.innerHTML, /id="bulk-details-submit"[^>]*disabled/);

  vm.runInContext('clearLocalAccount()', context);
  assert.equal(state.ui.modal.open, false);
  assert.equal(modalContentNode.innerHTML, '');
});

test('member dialogs use shared form controls and update permission hints with the selected role', () => {
  const { context, state } = youtubeCardContext();
  state.activeWorkspaceRole = 'owner';
  state.workspaceMembers = [{ member_id: 'mem-1', email: 'member@example.invalid', role: 'operator' }];
  const modalNode = { style: {}, setAttribute() {}, querySelector() { return null; } };
  const modalContentNode = { innerHTML: '', querySelector() { return null; } };
  const inviteHint = { textContent: '' };
  const roleHint = { textContent: '' };
  const defaultGet = context.document.getElementById;
  context.document.getElementById = (id) => {
    if (id === 'portal-modal') return modalNode;
    if (id === 'portal-modal-content') return modalContentNode;
    if (id === 'invite-role-hint') return inviteHint;
    if (id === 'member-role-hint') return roleHint;
    return defaultGet(id);
  };

  vm.runInContext('openInviteMemberModal()', context);
  assert.match(modalContentNode.innerHTML, /class="form-control" id="invite-email"/);
  assert.match(modalContentNode.innerHTML, /class="form-control" id="invite-role"/);
  assert.match(modalContentNode.innerHTML, /Manages devices and streams\. Members and billing stay read-only\./);
  vm.runInContext('handleDocumentChange({ target: { id: "invite-role", value: "finance", closest() { return null; }, matches() { return false; } } })', context);
  assert.equal(inviteHint.textContent, 'Manages billing. Members and devices stay read-only.');

  vm.runInContext('openMemberRoleModal({ dataset: { memberId: "mem-1" } })', context);
  assert.match(modalContentNode.innerHTML, /class="form-control" id="member-role"/);
  assert.doesNotMatch(modalContentNode.innerHTML, /<option value="owner"/);
  vm.runInContext('handleDocumentChange({ target: { id: "member-role", value: "finance", closest() { return null; }, matches() { return false; } } })', context);
  assert.equal(roleHint.textContent, 'Manages billing. Members and devices stay read-only.');
});
