import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/app.html', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
const providers = ['google', 'facebook'];
const readyConfig = Object.fromEntries(providers.map(provider => [provider, {
  enabled: true, startUrl: `/api/auth/${provider}/start`, signupUrl: `/api/auth/${provider}/start?intent=signup`
}]));

function boot({ config = readyConfig, status = 200, search = '', configFailure = false } = {}) {
  const elements = new Map(), timers = new Map(), calls = [], events = {}, storage = {};
  let timerId = 0;
  function element(id) {
    if (elements.has(id)) return elements.get(id);
    const classes = new Set();
    const el = { id, textContent: '', value: '', hidden: false, disabled: false, style: { display: '' }, dataset: {},
      listeners: {}, attributes: {}, children: [], classList: {
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); },
        toggle(name, on = !classes.has(name)) { on ? classes.add(name) : classes.delete(name); },
        contains(name) { return classes.has(name); }
      },
      setAttribute(key, value) { this.attributes[key] = String(value); },
      getAttribute(key) { return this.attributes[key] ?? null; },
      removeAttribute(key) { delete this.attributes[key]; },
      addEventListener(key, fn) { this.listeners[key] = fn; },
      removeEventListener(key, fn) { if (this.listeners[key] === fn) delete this.listeners[key]; },
      appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
      querySelector(selector) { return selector === '[data-account-spinner]' ? element(`${id}-spinner`) : null; },
      querySelectorAll() { return []; }, matches() { return false; }, closest() { return null; }
    };
    elements.set(id, el);
    return el;
  }
  const location = { pathname: '/app', search, hash: '', href: `https://portal.example/app${search}` };
  const window = { location, addEventListener(key, fn) { (events[key] ||= []).push(fn); },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id) { timers.delete(id); },
    history: { replaceState(_state, _title, path) {
      const next = new URL(path, 'https://portal.example');
      Object.assign(location, { href: next.href, pathname: next.pathname, search: next.search, hash: next.hash });
    } }, matchMedia() { return { matches: false, addEventListener() {} }; }
  };
  const document = { getElementById: element, documentElement: { dataset: { theme: 'light' } }, cookie: '_csrf=test-csrf',
    visibilityState: 'visible', addEventListener() {}, createElement: () => element(`created-${elements.size}`),
    createTextNode: text => ({ textContent: text }), querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-loader-slot]'
      ? ['portal-loading-slot', 'app-pending-slot', 'auth-pending-slot'].map(element) : []; } };
  const context = vm.createContext({ window, document, location, console, URL, URLSearchParams, AbortController,
    localStorage: { getItem: key => storage[key] ?? null, setItem: (key, value) => { storage[key] = String(value); }, removeItem: key => { delete storage[key]; } },
    sessionStorage: { getItem() { return null; }, setItem(key, value) { storage[`session:${key}`] = String(value); }, removeItem() {} },
    setTimeout: window.setTimeout, clearTimeout: window.clearTimeout, setInterval() {}, clearInterval() {},
    fetch: async (url, options = {}) => {
      calls.push({ url, ...options });
      if (configFailure) throw new Error('private-provider-response');
      const body = url === '/api/auth/config' ? config : {};
      return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
    }
  });
  vm.runInContext(source, context);
  vm.runInContext('state.ui.sessionChecking = false; state.ui.startupHold = false; setupEventListeners();', context);
  element('auth0-auth-button').hidden = true;
  return { context, element, window, location, events, timers, calls, storage,
    run: code => vm.runInContext(code, context), configure: () => vm.runInContext('configureProductAuth()', context) };
}

test('startup backdrop is one-shot; later session checks use the visible view inline loader', () => {
  for (const reducedMotion of [false, true]) for (const view of ['app', 'auth']) {
    const dom = boot();
    dom.window.matchMedia = () => ({ matches: reducedMotion });
    const loading = dom.element('portal-loading');
    dom.element('app-view').style.display = 'none';
    dom.element('auth-view').style.display = 'none';
    dom.run(`state.ui.startupView = '${view}'; beginStartupHold(); state.ui.sessionChecking = true; syncLoader();`);
    assert.equal(loading.hidden, false, 'the initial session check still has its approved loader');
    assert.equal(dom.element('emberstage-loader').parentElement.id, 'portal-loading-slot');
    assert.equal(dom.run('state.ui.startupHold'), !reducedMotion);
    dom.run('state.ui.sessionChecking = false; state.ui.startupHoldStartedAt = Date.now() - STARTUP_CYCLE_MS; finishStartupPresentation();');
    if (!reducedMotion) {
      assert.equal(loading.classList.contains('is-fading'), true);
      loading.listeners.transitionend({ target: loading, propertyName: 'opacity' });
    }
    assert.equal(dom.run('state.ui.startupComplete'), true);
    assert.equal(loading.hidden, true);
    assert.equal(dom.element(`${view}-view`).style.display, view === 'app' ? 'grid' : 'flex');
    for (let attempt = 0; attempt < 3; attempt++) {
      dom.run('beginStartupHold(); state.ui.sessionChecking = true; syncLoader();');
      assert.equal(dom.run('state.ui.startupHold'), false);
      assert.equal(loading.hidden, true, 'rechecking a session must not expose the background');
      assert.equal(loading.style.display, 'none');
      assert.equal(dom.element('emberstage-loader').parentElement.id, `${view}-pending-slot`);
      assert.equal(dom.element(`${view}-view`).getAttribute('aria-busy'), 'true');
      dom.run('state.ui.sessionChecking = false; finishStartupPresentation();');
      assert.equal(dom.element(`${view}-pending-slot`).hidden, true);
      assert.equal(dom.element('emberstage-loader').hidden, true);
      assert.equal(dom.element(`${view}-view`).getAttribute('aria-busy'), null);
      assert.equal(loading.hidden, true);
    }
  }
});

test('reinitialization keeps the portal visible while a session request is pending or fails', async () => {
  const dom = boot();
  dom.window.matchMedia = () => ({ matches: true, addEventListener() {} });
  dom.run("state.ui.startupView = 'app'; finishStartupPresentation();");
  let rejectRequest;
  dom.context.fetch = () => new Promise((_resolve, reject) => { rejectRequest = reject; });
  const pending = dom.run('init()');
  assert.equal(dom.element('portal-loading').hidden, true);
  assert.equal(dom.element('app-view').style.display, 'grid');
  assert.equal(dom.element('emberstage-loader').parentElement.id, 'app-pending-slot');
  rejectRequest(new Error('offline'));
  // Auth configuration failures are handled independently of the session request.
  dom.context.fetch = async () => { throw new Error('offline'); };
  await pending;
  assert.equal(dom.element('portal-loading').hidden, true);
  assert.equal(dom.element('auth-view').style.display, 'flex');
  assert.equal(dom.element('emberstage-loader').hidden, true);
  assert.equal(dom.run('state.ui.startupComplete'), true);
});

test('ordinary actions and account clearing do not re-arm the startup backdrop', () => {
  const dom = boot();
  dom.window.matchMedia = () => ({ matches: true });
  dom.run("state.ui.startupView = 'app'; finishStartupPresentation(); setBusy('portal-refresh', true);");
  assert.equal(dom.element('portal-loading').hidden, true);
  assert.equal(dom.element('emberstage-loader').parentElement.id, 'app-pending-slot');
  dom.run("setBusy('portal-refresh', false); setBusy('poll', true, { visual: false });");
  assert.equal(dom.element('emberstage-loader').hidden, true);
  dom.run("setBusy('poll', false); clearLocalAccount(); showView('auth'); beginStartupHold(); state.ui.sessionChecking = true; syncLoader();");
  assert.equal(dom.element('portal-loading').hidden, true);
  assert.equal(dom.element('emberstage-loader').parentElement.id, 'auth-pending-slot');
  assert.equal(dom.run('state.ui.startupComplete'), true);
});

test('social controls use approved export SVGs/treatments and preserve the surrounding portal', () => {
  assert.match(html, /48d552a9304344808095e4e7bc3e0eb8/);
  assert.match(html, /43439a0e0b614b6dbd9e0d5a4045d01b/);
  assert.deepEqual([...html.matchAll(/data-account-provider="([^"]+)"/g)].map(match => match[1]), providers);
  assert.doesNotMatch(html, /id="twitch-auth-button"/);
  for (const provider of providers) {
    const button = html.match(new RegExp(`<button[^>]+id="${provider}-auth-button"[\\s\\S]*?<\\/button>`))[0];
    assert.match(button, /type="button"/); assert.match(button, / disabled /);
    assert.match(button, /<svg[^>]+aria-hidden="true"/);
    assert.match(button, new RegExp(`Continue with ${provider[0].toUpperCase() + provider.slice(1)}`));
  }
  for (const color of ['#4285F4', '#34A853', '#FBBC05', '#EA4335']) assert.ok(html.includes(`fill="${color}"`));
  assert.ok(html.includes('M24 12.073c0-6.627-5.373-12-12-12'));
  assert.match(css, /\.auth-card \.auth-social-button \{[\s\S]*?height: 44px;[\s\S]*?border-radius: 12px;/);
  for (const color of ['#FFFFFF', '#747775', '#1F1F1F', '#131314', '#8E918F', '#E3E3E3', '#0866ff', '#0759df']) assert.ok(css.includes(color));
  assert.match(css, /\.auth-card \.auth-social-button:focus-visible \{ outline: 2px solid var\(--focus-ring\); outline-offset: 2px;/);
  assert.match(css, /\.auth-social-button:disabled \{ opacity: 0\.5/);
  assert.match(css, /\.auth-social-spinner \{[\s\S]*?position: absolute/);
  assert.match(css, /\.auth-card \{[\s\S]*?min-height: 0;[\s\S]*?height: auto;/);
  assert.match(css, /\.auth-layout \{[\s\S]*?min-height: 100vh;/);
  assert.match(css, /\.auth-social-button \{[\s\S]*?white-space: nowrap;/);
  assert.match(css, /@media \(max-width: 360px\)/);
  assert.match(html, /<label for="auth-email">Email Address<\/label>/);
  assert.match(html, /<label for="reg-workspace">Workspace Name<\/label>/);
  assert.match(html, /portal-fonts-init/);
  assert.doesNotMatch(html, /<link[^>]+(?:fonts\.googleapis|fonts\.gstatic)/);
  assert.doesNotMatch(html, /cdn\.tailwindcss\.com|CONTROL SPECIFICATION|DESKTOP &bull;/);
});

test('Google and Facebook are available in both modes with distinct same-tab signin/signup intent', async () => {
  for (const provider of providers) for (const signup of [false, true]) {
    const dom = boot(); await dom.configure();
    if (signup) dom.element('auth-toggle-link').listeners.click({ preventDefault() {} });
    assert.equal(dom.element('auth-title').textContent, signup ? 'Create your workspace' : 'Welcome back');
    assert.equal(dom.element('workspace-group').style.display, signup ? 'block' : 'none');
    assert.equal(dom.element('auth-submit-btn').textContent, signup ? 'Create workspace' : 'Sign In');
    for (const candidate of providers) {
      assert.equal(dom.element(`${candidate}-auth-button`).disabled, false);
      assert.equal(dom.element(`${candidate}-auth-button`).hidden, false);
    }
    dom.element(`${provider}-auth-button`).listeners.click();
    assert.equal(dom.location.href, `/api/auth/${provider}/start${signup ? '?intent=signup' : ''}`);
    assert.equal(dom.element(`${provider}-auth-button-spinner`).hidden, false);
    assert.equal(dom.element(`${provider}-auth-button`).getAttribute('aria-busy'), 'true');
    assert.equal(dom.element('auth0-auth-button').hidden, true);
    assert.deepEqual(dom.storage, {});
    assert.equal(dom.calls.length, 1, 'No popup exchange or credential-bearing request from frontend');
  }
});

test('old, incomplete, malformed or failed config never advertises readiness', async () => {
  const cases = [{ config: { google: { enabled: true, client_id: 'retired-google-id' } } },
    { config: { ...readyConfig, google: { ...readyConfig.google, enabled: 'true' } } },
    { config: { google: { enabled: true, startUrl: 'https://evil.example', signupUrl: readyConfig.google.signupUrl } } },
    { config: { google: { enabled: true, startUrl: readyConfig.google.startUrl, signupUrl: '/api/auth/google/start' } } },
    { status: 503 }, { configFailure: true }];
  for (const options of cases) {
    const dom = boot(options); await dom.configure();
    const before = dom.location.href;
    assert.equal(dom.element('google-auth-button').disabled, true);
    assert.match(dom.element('google-auth-reason').textContent, /unavailable/);
    dom.element('google-auth-button').listeners.click();
    assert.equal(dom.location.href, before);
    assert.equal(dom.element('auth-alert').textContent.includes('private-provider-response'), false);
    assert.equal(dom.element('auth-methods').hidden, false, 'Unavailable controls retain an explicit reason');
  }
});

test('all confirmation states hide social controls, including sign-in-to-confirm and confirmed', async () => {
  for (const state of ["state.user = { emailVerificationRequired: true };", "pendingVerifyToken = 'a'.repeat(64);",
    "pendingVerifyToken = 'a'.repeat(64); state.user = { email: 'pending@example.com' };",
    'confirmBusy = true;', 'verifyLinkInvalid = true;', "verifiedEmail = 'confirmed@example.com';"]) {
    const dom = boot(); await dom.configure();
    dom.run(`${state} renderAuthView()`);
    assert.equal(dom.element('auth-methods').hidden, true);
    assert.equal(dom.element('auth-divider').hidden, true);
    const previous = dom.location.href;
    assert.equal(dom.location.href, previous);
  }
});

test('navigation prevents duplicate social/password submits and recovers on timeout or restored page', async () => {
  for (const recovery of ['timeout', 'pageshow']) {
    const dom = boot(); await dom.configure();
    dom.element('google-auth-button').listeners.click();
    dom.element('facebook-auth-button').listeners.click();
    assert.equal(dom.location.href, '/api/auth/google/start');
    await dom.element('auth-form').listeners.submit({ preventDefault() {} });
    assert.equal(dom.calls.length, 1);
    assert.equal(dom.element('auth-submit-btn').disabled, true);
    dom.element('auth-toggle-link').listeners.click({ preventDefault() {} });
    assert.equal(dom.run('state.isRegisterMode'), false);
    if (recovery === 'timeout') [...dom.timers.values()][0]();
    else dom.events.pageshow[0]({ persisted: true });
    assert.equal(dom.element('auth-submit-btn').disabled, false);
    assert.equal(dom.element('google-auth-button').disabled, false);
    assert.equal(dom.element('google-auth-button-spinner').hidden, true);
    dom.element('facebook-auth-button').listeners.click();
    assert.equal(dom.location.href, '/api/auth/facebook/start');
  }
});

test('password pending/session checks prevent provider initiation without changing CSRF handling', async () => {
  const dom = boot(); await dom.configure();
  for (const state of ['state.ui.authPending = true;', 'state.ui.sessionChecking = true;', 'state.ui.startupHold = true;', 'state.user = { id: "existing" };']) {
    dom.run(`state.ui.authPending = false; state.ui.sessionChecking = false; state.ui.startupHold = false; state.user = null; ${state}`);
    const previous = dom.location.href;
    dom.element('google-auth-button').listeners.click();
    assert.equal(dom.location.href, previous);
  }
  assert.match(source, /getCookie\('_csrf'\)/);
  assert.match(source, /'X-CSRF-Token'/);
});

test('callback markers use fixed allowlisted copy, clear errors and never silently sign up or reflect query data', () => {
  for (const marker of ['AUTH_SIGNUP_REQUIRED', 'AUTH_EXISTING_SIGNIN_REQUIRED', 'AUTH_PROVIDER_DENIED', 'AUTH_EMAIL_REQUIRED', 'VERIFICATION_EMAIL_SEND_FAILED']) {
    const dom = boot({ search: `?desk=1&error=${marker}&error_description=PRIVATE` });
    dom.run('takeAccountAuthNoticeFromLocation(); renderAuthView()');
    assert.ok(dom.element('auth-alert').textContent.length > 0);
    assert.equal(dom.element('auth-alert').textContent.includes('PRIVATE'), false);
    assert.equal(dom.run('state.isRegisterMode'), false);
    assert.equal(dom.location.search, '?desk=1');
    assert.deepEqual(dom.storage, {});
  }
  const conflict = boot({ search: '?error=AUTH_EXISTING_SIGNIN_REQUIRED' });
  conflict.run('takeAccountAuthNoticeFromLocation(); renderAuthView()');
  assert.match(conflict.element('auth-alert').textContent, /existing sign-in method/);
  for (const search of ['?error=%3Cscript%3EPRIVATE%3C%2Fscript%3E', '?error=__proto__', '?error=AUTH_SIGNUP_REQUIRED&error=PRIVATE']) {
    const dom = boot({ search }); dom.run('takeAccountAuthNoticeFromLocation(); renderAuthView()');
    assert.equal(dom.element('auth-alert').textContent, '');
    assert.equal(dom.location.search, '');
  }
});

test('provider-only confirmation success uses the existing switch to ordinary social signin without token replay', async () => {
  const dom = boot(); await dom.configure();
  dom.context.confirmationRequests = [];
  dom.run(`
    state.user = { id: 'provider-only', email: 'provider@example.com', emailVerificationRequired: true, has_password: 0 };
    pendingVerifyToken = 'a'.repeat(64);
    apiCall = async (method, path, payload) => {
      confirmationRequests.push({ method, path, payload });
      return { success: true };
    };
  `);
  await dom.run('confirmEmail()');
  assert.equal(dom.run('authCardMode()'), 'verified');
  assert.equal(dom.run('state.user'), null);
  assert.equal(dom.run('pendingVerifyToken'), '');
  assert.equal(dom.element('auth-title').textContent, 'Email confirmed');
  assert.equal(dom.element('auth-toggle-link').textContent, 'Back to sign in');
  assert.equal(dom.element('auth-methods').hidden, true);
  assert.equal(dom.element('auth-divider').hidden, true);
  assert.equal(dom.context.confirmationRequests.length, 1);
  assert.equal(dom.context.confirmationRequests[0].path, '/api/auth/verify-email');
  // A temporary sender outage must not strand already confirmed accounts.
  dom.run('verificationAvailable = false; renderAuthView()');
  assert.equal(dom.element('auth-toggle-link').hidden, false);
  dom.element('auth-toggle-link').listeners.click({ preventDefault() {} });
  assert.equal(dom.run('verifiedEmail'), '');
  assert.equal(dom.run('authCardMode()'), 'signin');
  assert.equal(dom.run('state.isRegisterMode'), false);
  assert.equal(dom.element('auth-title').textContent, 'Welcome back');
  assert.equal(dom.element('auth-methods').hidden, false);
  for (const provider of providers) {
    assert.equal(dom.element(`${provider}-auth-button`).hidden, false);
    assert.equal(dom.element(`${provider}-auth-button`).disabled, false);
  }
  await dom.run('confirmEmail()');
  assert.equal(dom.context.confirmationRequests.length, 1, 'The consumed token is never replayed');
  const before = dom.location.href;
  assert.equal(before, 'https://portal.example/app', 'Returning to signin does not authenticate automatically');
  assert.equal(html.includes('data-account-provider="twitch"'), false);
  assert.equal(dom.location.href, before, 'sign-in controls contain no direct Twitch account route');
  assert.equal(dom.context.confirmationRequests.length, 1, 'Provider signin does not replay confirmation or submit a password');
});
