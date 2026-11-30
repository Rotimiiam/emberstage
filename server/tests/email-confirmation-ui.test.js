import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const appJsPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/app.js');
const appJs = fs.readFileSync(appJsPath, 'utf8');
const TOKEN = 'a'.repeat(64);

function element(id = '') {
  const el = {
    id,
    tagName: 'DIV',
    className: '',
    value: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    dataset: {},
    style: { display: '' },
    children: [],
    parentElement: null,
    listeners: {},
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() { return false; }
    },
    setAttribute() {},
    getAttribute() { return null; },
    removeAttribute() {},
    addEventListener(event, cb) { el.listeners[event] = cb; },
    removeEventListener() {},
    appendChild(child) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  return el;
}

function boot({ hash = '', cookie = '_csrf=csrf-test', routes = {} } = {}) {
  const elements = {};
  const storage = {};
  const calls = [];
  const location = {
    href: `https://portal.example/app${hash}`,
    pathname: '/app',
    search: '',
    hash
  };
  const document = {
    documentElement: { dataset: {} },
    cookie,
    visibilityState: 'visible',
    hidden: false,
    activeElement: null,
    getElementById(id) {
      if (!elements[id]) elements[id] = element(id);
      return elements[id];
    },
    addEventListener(event, cb) {
      document.listeners[event] = cb;
    },
    listeners: {},
    createElement: () => element(),
    createTextNode: (text) => ({ textContent: text }),
    querySelector() { return null; },
    querySelectorAll() { return []; }
  };
  const window = {
    location,
    history: {
      replaceState(_state, _title, url) {
        const next = new URL(url, 'https://portal.example');
        location.href = next.href;
        location.pathname = next.pathname;
        location.search = next.search;
        location.hash = next.hash;
      }
    },
    listeners: {},
    addEventListener(event, cb) {
      (window.listeners[event] ||= []).push(cb);
    },
    matchMedia() { return { matches: true, addEventListener() {} }; },
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {}
  };
  const fetch = async (url, options = {}) => {
    calls.push({
      url: String(url),
      method: options.method || 'GET',
      body: options.body,
      headers: options.headers || {},
      hash: location.hash,
      href: location.href
    });
    const found = Object.entries(routes).find(([route]) => String(url) === route);
    const route = found ? found[1] : { status: 200, body: {} };
    if (route.throw) {
      const failure = new Error(route.message || 'network down');
      if (route.name) failure.name = route.name;
      throw failure;
    }
    const payload = JSON.stringify(route.body ?? {});
    return {
      ok: route.status < 400,
      status: route.status,
      json: async () => JSON.parse(payload),
      text: async () => payload
    };
  };
  const context = vm.createContext({
    document,
    window,
    location,
    localStorage: {
      getItem: (key) => storage[key] ?? null,
      setItem: (key, value) => { storage[key] = String(value); },
      removeItem: (key) => { delete storage[key]; }
    },
    sessionStorage: {
      getItem: (key) => storage[`s:${key}`] ?? null,
      setItem: (key, value) => { storage[`s:${key}`] = String(value); },
      removeItem: (key) => { delete storage[`s:${key}`]; }
    },
    console,
    URL,
    URLSearchParams,
    AbortController,
    fetch,
    setTimeout() { return 0; },
    clearTimeout() {},
    setInterval: window.setInterval,
    clearInterval: window.clearInterval
  });
  vm.runInContext(appJs, context);
  return { context, document, location, calls, storage, elements, window, routes };
}

function text(document) {
  return ['auth-title', 'auth-subcopy', 'auth-alert', 'auth-confirm-email', 'auth-confirm-status', 'auth-confirm-primary', 'auth-mode-label']
    .map((id) => document.getElementById(id).textContent || '')
    .join('\n');
}

const pendingUser = {
  id: 'u_ada',
  email: 'ada@example.com',
  emailVerified: false,
  emailVerificationRequired: true
};

test('email confirmation: an open tab takes a pasted confirmation link without using it', async () => {
  const signedIn = { id: 'u_ada', email: 'ada@example.com', emailVerified: true, emailVerificationRequired: false };
  const dom = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: signedIn } },
      '/api/workspaces': { status: 200, body: { workspaces: [{ id: 'w_1', name: 'Sunday' }] } }
    }
  });
  await vm.runInContext('init()', dom.context);
  assert.equal(dom.document.getElementById('app-view').style.display, 'grid');
  assert.equal(vm.runInContext('state.activeWorkspaceId', dom.context), 'w_1');
  dom.location.hash = `#verify-email=${TOKEN}`;
  dom.location.href = `https://portal.example/app#verify-email=${TOKEN}`;
  const before = dom.calls.length;
  await dom.window.listeners.hashchange[0]();
  assert.equal(dom.calls[before].hash, '');
  assert.equal(dom.location.hash, '');
  assert.equal(dom.calls.slice(before).some((call) => call.url === '/api/auth/verify-email'), false);
  assert.equal(dom.calls.slice(before).some((call) => call.url === '/api/auth/logout'), false);
  assert.equal(dom.calls.slice(before).some((call) => call.url === '/api/workspaces'), false);
  assert.equal(vm.runInContext('state.user.email', dom.context), 'ada@example.com');
  assert.equal(vm.runInContext('state.activeWorkspaceId', dom.context), null);
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Confirm email');
  assert.equal(text(dom.document).includes(TOKEN), false);

  const signedOut = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 401, body: { error: 'Unauthorized' } }
    }
  });
  await vm.runInContext('init()', signedOut.context);
  signedOut.location.hash = `#verify-email=${TOKEN}`;
  signedOut.location.href = `https://portal.example/app#verify-email=${TOKEN}`;
  const signedOutBefore = signedOut.calls.length;
  await signedOut.window.listeners.hashchange[0]();
  assert.equal(signedOut.calls[signedOutBefore].hash, '');
  assert.equal(signedOut.calls.slice(signedOutBefore).some((call) => call.url === '/api/auth/verify-email'), false);
  assert.equal(vm.runInContext('state.user', signedOut.context), null);
  assert.equal(signedOut.document.getElementById('auth-title').textContent, 'Sign in to confirm your email');
});

test('email confirmation: fragment is cleared before any request and is not consumed automatically', async () => {
  const dom = boot({
    hash: `#verify-email=${TOKEN}`,
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 401, body: { error: 'Unauthorized' } }
    }
  });
  await vm.runInContext('init()', dom.context);
  assert.equal(dom.location.hash, '');
  assert.equal(dom.location.href.includes(TOKEN), false);
  assert.equal(dom.calls[0].hash, '');
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/verify-email'), false);
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Sign in to confirm your email');
  assert.equal(text(dom.document).includes(TOKEN), false);
  assert.equal(JSON.stringify(dom.storage).includes(TOKEN), false);
  assert.equal(vm.runInContext('pendingVerifyToken', dom.context), TOKEN);
});

test('email confirmation: a malformed fragment is invalid and never posted', async () => {
  const dom = boot({
    hash: '#verify-email=NOT-A-TOKEN',
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 401, body: { error: 'Unauthorized' } }
    }
  });
  await vm.runInContext('init()', dom.context);
  assert.equal(dom.location.hash, '');
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/verify-email'), false);
  assert.equal(dom.document.getElementById('auth-title').textContent, "This link can't be used");
  assert.equal(dom.document.getElementById('auth-alert').textContent, 'This confirmation link is expired or invalid. It was not used.');
  assert.equal(text(dom.document).includes('NOT-A-TOKEN'), false);
});

test('email confirmation: a signed-in account can confirm explicitly and is not signed out first', async () => {
  const dom = boot({
    hash: `#verify-email=${TOKEN}`,
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } }
    }
  });
  await vm.runInContext('init()', dom.context);
  assert.equal(dom.calls.some((call) => call.url === '/api/workspaces'), false);
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/logout'), false);
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/verify-email'), false);
  assert.equal(dom.document.getElementById('app-view').style.display, 'none');
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Confirm email');
  assert.match(dom.document.getElementById('auth-subcopy').textContent, /Opening it did not confirm the address/);
  assert.equal(dom.document.getElementById('auth-confirm-primary').textContent, 'Confirm email');
  assert.equal(dom.document.getElementById('auth-confirm').hidden, false);
  assert.equal(dom.document.getElementById('auth-form').hidden, true);
});

test('email confirmation: success ends the session and returns to sign-in without another login', async () => {
  const dom = boot({
    hash: `#verify-email=${TOKEN}`,
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } },
      '/api/auth/verify-email': { status: 200, body: { success: true } }
    }
  });
  await vm.runInContext('init()', dom.context);
  await vm.runInContext('confirmEmail()', dom.context);
  const verify = dom.calls.find((call) => call.url === '/api/auth/verify-email');
  assert.equal(verify.method, 'POST');
  assert.equal(verify.headers['X-CSRF-Token'], 'csrf-test');
  assert.deepEqual(JSON.parse(verify.body), { token: TOKEN });
  assert.equal(dom.calls.filter((call) => call.url === '/api/auth/verify-email').length, 1);
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/login'), false);
  assert.equal(vm.runInContext('state.user', dom.context), null);
  assert.equal(vm.runInContext('state.activeWorkspaceId', dom.context), null);
  assert.equal(vm.runInContext('pendingVerifyToken', dom.context), '');
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Email confirmed');
  assert.equal(dom.document.getElementById('auth-alert').textContent, 'Email confirmed. This session has ended.');
  assert.match(dom.document.getElementById('auth-subcopy').textContent, /ada@example.com is confirmed/);
  assert.equal(dom.document.getElementById('app-view').style.display, 'none');
  assert.equal(text(dom.document).includes(TOKEN), false);
});

test('email confirmation: a rejected token is generic and signs out only from Back to sign in', async () => {
  const dom = boot({
    hash: `#verify-email=${TOKEN}`,
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } },
      '/api/auth/verify-email': { status: 400, body: { error: 'EMAIL_VERIFICATION_INVALID' } },
      '/api/auth/logout': { status: 200, body: { success: true } }
    }
  });
  await vm.runInContext('init()', dom.context);
  await vm.runInContext('confirmEmail()', dom.context);
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/logout'), false);
  assert.equal(dom.document.getElementById('auth-title').textContent, "This link can't be used");
  assert.equal(dom.document.getElementById('auth-alert').textContent, 'This confirmation link is expired or invalid. It was not used.');
  assert.equal(text(dom.document).includes('EMAIL_VERIFICATION_INVALID'), false);
  assert.equal(text(dom.document).includes(TOKEN), false);
  assert.equal(dom.document.getElementById('auth-confirm-primary').textContent, 'Back to sign in');
  await vm.runInContext('backToSignIn()', dom.context);
  assert.equal(dom.calls.some((call) => call.url === '/api/auth/logout'), true);
  assert.equal(vm.runInContext('state.user', dom.context), null);
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Welcome back');
});

test('email confirmation: a lost verify response is not called invalid and is not replayed', async () => {
  const verifiedUser = { id: 'u_ada', email: 'ada@example.com', emailVerified: true, emailVerificationRequired: false };
  const dom = boot({
    hash: `#verify-email=${TOKEN}`,
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } },
      '/api/auth/verify-email': { throw: true, message: 'network down' },
      '/api/auth/login': { status: 200, body: { success: true, user: verifiedUser } },
      '/api/workspaces': { status: 200, body: { workspaces: [{ id: 'w_1', name: 'Sunday' }] } }
    }
  });
  await vm.runInContext('init()', dom.context);
  await vm.runInContext('confirmEmail()', dom.context);
  assert.equal(dom.calls.filter((call) => call.url === '/api/auth/verify-email').length, 1);
  assert.equal(vm.runInContext('pendingVerifyToken', dom.context), '');
  assert.equal(vm.runInContext('state.user', dom.context), null);
  assert.equal(dom.document.getElementById('auth-form').hidden, false);
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Welcome back');
  assert.equal(dom.document.getElementById('auth-alert').textContent, 'We could not check the confirmation. Sign in again to check your account.');
  assert.equal(text(dom.document).includes('expired'), false);
  assert.equal(text(dom.document).includes('invalid'), false);
  assert.equal(text(dom.document).includes('not used'), false);
  assert.equal(text(dom.document).includes(TOKEN), false);

  dom.routes['/api/auth/me'] = { status: 200, body: { success: true, user: verifiedUser } };
  dom.document.getElementById('auth-email').value = 'ada@example.com';
  dom.document.getElementById('auth-password').value = 'password12';
  await dom.document.getElementById('auth-form').listeners.submit({ preventDefault() {} });
  assert.equal(dom.calls.filter((call) => call.url === '/api/auth/verify-email').length, 1);
  assert.equal(dom.calls.filter((call) => call.url === '/api/auth/resend-verification').length, 0);
  assert.equal(dom.document.getElementById('app-view').style.display, 'grid');

  const stillPending = boot({
    hash: `#verify-email=${TOKEN}`,
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } },
      '/api/auth/verify-email': { status: 503, body: { error: 'unavailable' } },
      '/api/auth/login': { status: 200, body: { success: true, user: pendingUser } }
    }
  });
  await vm.runInContext('init()', stillPending.context);
  await vm.runInContext('confirmEmail()', stillPending.context);
  assert.equal(stillPending.document.getElementById('auth-alert').textContent, 'We could not check the confirmation. Sign in again to check your account.');
  assert.equal(text(stillPending.document).includes('not used'), false);
  stillPending.document.getElementById('auth-email').value = 'ada@example.com';
  stillPending.document.getElementById('auth-password').value = 'password12';
  await stillPending.document.getElementById('auth-form').listeners.submit({ preventDefault() {} });
  assert.equal(stillPending.calls.filter((call) => call.url === '/api/auth/verify-email').length, 1);
  assert.equal(stillPending.document.getElementById('auth-title').textContent, 'Check your email');
  assert.equal(stillPending.document.getElementById('auth-subcopy').textContent.includes('We sent'), false);
  assert.equal(stillPending.document.getElementById('app-view').style.display, 'none');
});

test('email confirmation: a later password login does not claim a message was sent', async () => {
  const dom = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/login': { status: 200, body: { success: true, user: pendingUser } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } }
    }
  });
  await vm.runInContext('init()', dom.context);
  dom.document.getElementById('auth-email').value = 'ada@example.com';
  dom.document.getElementById('auth-password').value = 'password12';
  await dom.document.getElementById('auth-form').listeners.submit({ preventDefault() {} });
  assert.equal(dom.document.getElementById('auth-subcopy').textContent, 'Confirm your email to continue. Open your confirmation link, or use Resend confirmation.');
  assert.equal(dom.document.getElementById('auth-subcopy').textContent.includes('We sent'), false);
  assert.equal(dom.calls.some((call) => call.url === '/api/workspaces'), false);
});

test('email confirmation: pending login does not claim mail was sent and cannot open the portal', async () => {
  const dom = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: false } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } }
    }
  });
  await vm.runInContext('init()', dom.context);
  assert.equal(dom.calls.some((call) => call.url === '/api/workspaces'), false);
  assert.equal(dom.document.getElementById('app-view').style.display, 'none');
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Check your email');
  assert.equal(dom.document.getElementById('auth-subcopy').textContent.includes('We sent'), false);
  assert.match(dom.document.getElementById('auth-subcopy').textContent, /unavailable right now/);
  assert.equal(dom.document.getElementById('auth-confirm-email').textContent, 'ada@example.com');
  assert.equal(dom.document.getElementById('auth-confirm-primary').textContent, 'Resend confirmation');
});

test('email confirmation: register reports a send only when the server says it was sent', async () => {
  const sent = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/register': { status: 201, body: { success: true, verificationEmailSent: true, user: pendingUser, workspace: { id: 'w_1', name: 'Sunday' } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } }
    }
  });
  await vm.runInContext('init()', sent.context);
  sent.document.getElementById('auth-email').value = 'ada@example.com';
  sent.document.getElementById('auth-password').value = 'password12';
  sent.document.getElementById('reg-workspace').value = 'Sunday';
  vm.runInContext('state.isRegisterMode = true', sent.context);
  await sent.document.getElementById('auth-form').listeners.submit({ preventDefault() {} });
  assert.equal(sent.document.getElementById('auth-subcopy').textContent, 'Confirm your email to continue. Open your confirmation link, or use Resend confirmation.');
  assert.equal(sent.calls.some((call) => call.url === '/api/workspaces'), false);

  const unsent = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/register': { status: 201, body: { success: true, verificationEmailSent: false, message: 'VERIFICATION_EMAIL_SEND_FAILED', user: pendingUser, workspace: { id: 'w_1', name: 'Sunday' } } },
      '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } }
    }
  });
  await vm.runInContext('init()', unsent.context);
  unsent.document.getElementById('auth-email').value = 'ada@example.com';
  unsent.document.getElementById('auth-password').value = 'password12';
  unsent.document.getElementById('reg-workspace').value = 'Sunday';
  vm.runInContext('state.isRegisterMode = true', unsent.context);
  await unsent.document.getElementById('auth-form').listeners.submit({ preventDefault() {} });
  assert.equal(unsent.document.getElementById('auth-subcopy').textContent.includes('We sent'), false);
  assert.match(unsent.document.getElementById('auth-subcopy').textContent, /could not send the confirmation email/);
  assert.equal(text(unsent.document).includes('VERIFICATION_EMAIL_SEND_FAILED'), false);
});

test('email confirmation: resend claims a send only for a real 200', async () => {
  async function resend(status, body) {
    const dom = boot({
      routes: {
        '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
        '/api/auth/me': { status: 200, body: { success: true, user: pendingUser } },
        '/api/auth/resend-verification': { status, body }
      }
    });
    await vm.runInContext('init()', dom.context);
    await vm.runInContext('resendConfirmation()', dom.context);
    const call = dom.calls.find((item) => item.url === '/api/auth/resend-verification');
    assert.equal(call.method, 'POST');
    assert.equal(call.body, '{}');
    assert.equal(call.headers['X-CSRF-Token'], 'csrf-test');
    return dom;
  }

  const ok = await resend(200, { success: true, verificationEmailSent: true });
  assert.equal(ok.document.getElementById('auth-alert').textContent, 'Confirmation link sent.');

  const limited = await resend(429, { error: 'VERIFICATION_EMAIL_RATE_LIMITED' });
  assert.equal(limited.document.getElementById('auth-alert').textContent, 'You can request another confirmation later.');
  assert.equal(limited.document.getElementById('auth-subcopy').textContent.includes('We sent'), false);

  const failed = await resend(503, { error: 'VERIFICATION_EMAIL_SEND_FAILED', verificationEmailSent: false });
  assert.equal(failed.document.getElementById('auth-alert').textContent, 'The confirmation email could not be sent. Try again.');
  assert.equal(failed.document.getElementById('auth-subcopy').textContent.includes('We sent'), false);
});

test('email confirmation: verified and legacy accounts still open the portal', async () => {
  const verified = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: { id: 'u_ada', email: 'ada@example.com', emailVerified: true, emailVerificationRequired: false } } },
      '/api/workspaces': { status: 200, body: { workspaces: [{ id: 'w_1', name: 'Sunday' }] } }
    }
  });
  await vm.runInContext('init()', verified.context);
  assert.equal(verified.calls.some((call) => call.url === '/api/workspaces'), true);
  assert.equal(verified.document.getElementById('app-view').style.display, 'grid');

  const legacy = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: true } } },
      '/api/auth/me': { status: 200, body: { success: true, user: { id: 'u_old', email: 'legacy@example.com', emailVerified: false, emailVerificationRequired: false } } },
      '/api/workspaces': { status: 200, body: { workspaces: [{ id: 'w_old', name: 'Legacy' }] } }
    }
  });
  await vm.runInContext('init()', legacy.context);
  assert.equal(legacy.calls.some((call) => call.url === '/api/workspaces'), true);
  assert.equal(legacy.document.getElementById('app-view').style.display, 'grid');
});

test('email confirmation: unavailable sender disables new signup', async () => {
  const dom = boot({
    routes: {
      '/api/auth/config': { status: 200, body: { emailVerification: { required: true, available: false } } },
      '/api/auth/me': { status: 401, body: { error: 'Unauthorized' } }
    }
  });
  await vm.runInContext('init()', dom.context);
  assert.equal(dom.document.getElementById('auth-toggle-link').hidden, true);
  vm.runInContext('state.isRegisterMode = true; renderAuthView()', dom.context);
  assert.equal(dom.document.getElementById('workspace-group').style.display, 'none');
  assert.equal(dom.document.getElementById('auth-title').textContent, 'Welcome back');
});
