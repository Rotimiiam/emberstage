import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Setup global test environment variables BEFORE importing application code
process.env.DATABASE_URL = ':memory:';
process.env.ENCRYPTION_SECRET = 'test-secret-key-must-be-long-and-secure-32-bytes!';
process.env.AUTH_SECRET = 'synthetic-auth-secret-distinct-from-encryption-32-bytes!';
for (const provider of ['GOOGLE', 'FACEBOOK', 'TWITCH']) {
  process.env[`AUTH_${provider}_CLIENT_ID`] = `${provider.toLowerCase()}-account-test-client`;
  process.env[`AUTH_${provider}_CLIENT_SECRET`] = `${provider.toLowerCase()}-synthetic-account-secret`;
}
process.env.PAYSTACK_SECRET_KEY = 'sk_test_mock';
process.env.PAYSTACK_PLAN_CODE = 'PLN_emberstage_test';
process.env.PAYSTACK_PLAN_AMOUNT = '300000';
process.env.PAYSTACK_CURRENCY = 'NGN';
process.env.APP_BASE_URL = 'http://127.0.0.1:3000';
process.env.SES_FROM_EMAIL = 'verified@example.com';
process.env.FAKE_WORKERS = 'true';

// Dynamically import to ensure environment variables are evaluated correctly at import time
const { handleRequest, providerOAuthClient } = await import('../src/server.js');
const { initDatabase, db, queryOne, queryAll } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { nangoClient } = await import('../src/nango-client.js');
const cryptoUtils = await import('../src/crypto-utils.js');
const { registerVerified } = await import('./verification-fixture.js');

// Re-initialize database in-memory for testing
initDatabase();

// Start test HTTP server on a dynamic port assigned by the OS
let server;
let baseUrl;

async function startServer() {
  return new Promise((resolve) => {
    server = http.createServer(handleRequest);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      process.env.APP_BASE_URL = baseUrl;
      resolve();
    });
  });
}

async function stopServer() {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

// Utility to parse cookies from Set-Cookie headers
function parseSetCookies(headers) {
  const setCookies = headers.getSetCookie ? headers.getSetCookie() : (headers.get('set-cookie') || '').split(',');
  const cookies = {};
  for (const sc of setCookies) {
    if (!sc) continue;
    const parts = sc.split(';')[0].split('=');
    if (parts[0] && parts[1]) {
      cookies[parts[0].trim()] = parts[1].trim();
    }
  }
  return cookies;
}

// Every auth integration test owns and restores its configuration, even on failure.
function isolateAuthConfig(t, extraKeys = []) {
  const keys = ['AUTH_GOOGLE_CLIENT_ID', 'AUTH_GOOGLE_CLIENT_SECRET',
    'AUTH_FACEBOOK_CLIENT_ID', 'AUTH_FACEBOOK_CLIENT_SECRET', 'AUTH_FACEBOOK_API_VERSION',
    'AUTH_TWITCH_CLIENT_ID', 'AUTH_TWITCH_CLIENT_SECRET',
    'AUTH0_DOMAIN', 'AUTH0_CLIENT_ID', 'AUTH0_CLIENT_SECRET', 'AUTH0_REDIRECT_URI', ...extraKeys];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of keys) delete process.env[key];
}

function createActiveDeviceToken(workspaceId, label) {
  const deviceId = `dev_${label}_${crypto.randomBytes(4).toString('hex')}`;
  const token = `device_${crypto.randomBytes(16).toString('hex')}`;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const now = new Date().toISOString();
  const expires = new Date(Date.now() + 86400000).toISOString();
  db.run("INSERT INTO devices (id, workspace_id, name, status, created_at) VALUES (?, ?, ?, 'active', ?)", [deviceId, workspaceId, label, now]);
  db.run("INSERT INTO device_sessions (id, device_id, refresh_token_hash, expires_at, refresh_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", [tokenHash, deviceId, `refresh_${tokenHash}`, expires, expires, now]);
  return { deviceId, token };
}

async function addVerifiedWorkspaceOwner(workspaceId) {
  const registration = await registerVerified(baseUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `${workspaceId}@example.test`, password: 'Password123!', workspaceName: `${workspaceId} owner` })
  });
  assert.equal(registration.status, 201);
  const { user } = await registration.json();
  db.run("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [workspaceId, user.id]);
}

async function rotateDeviceIngestKey(workspaceId, deviceId, cookies) {
  const response = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/${deviceId}/ingest-key/rotate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  const body = await response.json();
  assert.strictEqual(response.status, 200, body.error || 'Ingest key rotation should succeed');
  assert.ok(body.streamKey);
  return body;
}

test('Incoming preview uses signed web sessions, workspace roles, CSRF and strict origins', async t => {
  const previous = process.env.STREAM_PREVIEW_ENABLED;
  delete process.env.STREAM_PREVIEW_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.STREAM_PREVIEW_ENABLED;
    else process.env.STREAM_PREVIEW_ENABLED = previous;
  });
  async function owner(email) {
    const response = await registerVerified(baseUrl, { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'PreviewOwner123!', workspaceName: 'Preview fixture' }) });
    assert.equal(response.status, 201);
    return { body: await response.json(), cookies: parseSetCookies(response.headers) };
  }
  const first = await owner('preview-owner@example.test');
  const second = await owner('preview-finance@example.test');
  const ws = first.body.workspace.id;
  const cookie = Object.entries(first.cookies).map(([key, value]) => `${key}=${value}`).join('; ');
  const secondCookie = Object.entries(second.cookies).map(([key, value]) => `${key}=${value}`).join('; ');
  db.run('INSERT INTO memberships (workspace_id,user_id,role,id,created_at) VALUES (?,?,?,?,?)',
    [ws, second.body.user.id, 'finance', 'mem_preview_finance', new Date().toISOString()]);
  const endpoint = `${baseUrl}/api/workspaces/${ws}/streams/preview`;
  const allowed = await fetch(endpoint, { headers: { Cookie: cookie } });
  assert.equal(allowed.status, 200);
  assert.deepEqual((await allowed.json()).preview, { enabled: false, state: 'offline', streamId: null, manifestUrl: null });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Cookie: secondCookie } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/workspaces/${second.body.workspace.id}/streams/preview`, { headers: { Cookie: cookie } })).status, 403);
  for (const headers of [{ Origin: 'null' }, { Origin: 'https://evil.invalid' }, { 'Sec-Fetch-Site': 'same-site' }]) {
    assert.equal((await fetch(endpoint, { headers: { Cookie: cookie, ...headers } })).status, 403);
  }
  const device = createActiveDeviceToken(ws, 'preview_scope');
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${device.token}`, Origin: 'null' } })).status, 403);
  assert.equal((await fetch(endpoint, { headers: { Authorization: `Bearer ${device.token}` } })).status, 403);
  const start = `${baseUrl}/api/workspaces/${ws}/streams/ss_missing/preview/start`;
  assert.equal((await fetch(start, { method: 'POST', headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const disabled = await fetch(start, { method: 'POST', headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json', 'X-CSRF-Token': first.cookies._csrf }, body: '{}' });
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).error, 'PREVIEW_DISABLED');
});

async function publishIngestKey(streamKey) {
  return fetch(`${baseUrl}/api/streams/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: streamKey }).toString()
  });
}

async function waitForValue(readValue, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = readValue();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for expected state');
}

function paystackSignature(payload) {
  return crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(payload).digest('hex');
}

async function postPaystackWebhook(event) {
  const payload = JSON.stringify(event);
  return fetch(`${baseUrl}/api/billing/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-paystack-signature': paystackSignature(payload)
    },
    body: payload
  });
}

// Exercise the real payment validator with a server-owned checkout and a mocked
// provider response, never a test-only authorization path in application code.
async function verifiedTestPayment(workspaceId, reference = `test_${crypto.randomBytes(8).toString('hex')}`) {
  const now = new Date().toISOString();
  db.run(`INSERT INTO paystack_checkouts (reference,workspace_id,plan_code,amount,currency,mode,status,created_at,updated_at)
    VALUES (?,?,?,300000,'NGN','test','pending',?,?)`, [reference, workspaceId, process.env.PAYSTACK_PLAN_CODE, now, now]);
  const event = { event: 'charge.success', data: {
    id: crypto.randomInt(1, 1000000000), reference, status: 'success', domain: 'test', amount: 300000, currency: 'NGN',
    plan: process.env.PAYSTACK_PLAN_CODE, paid_at: now, customer: { customer_code: `CUS_${workspaceId.replace(/[^a-zA-Z0-9]/g, '')}` }
  } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url) === `https://api.paystack.co/transaction/verify/${reference}`) {
      return new Response(JSON.stringify({ status: true, data: event.data }), { status: 200 });
    }
    return originalFetch(url, opts);
  };
  try { assert.equal((await postPaystackWebhook(event)).status, 200); }
  finally { globalThis.fetch = originalFetch; }
  return event;
}

// Global test setup
const nativeFetch = globalThis.fetch;
test.before(async () => {
  // Clear any existing tables to guarantee test isolation and idempotency
  db.exec('DELETE FROM web_sessions');
  db.exec('DELETE FROM memberships');
  db.exec('DELETE FROM users');
  db.exec('DELETE FROM workspaces');
  db.exec('DELETE FROM devices');
  db.exec('DELETE FROM device_sessions');
  db.exec('DELETE FROM provider_connections');
  db.exec('DELETE FROM oauth_states');
  db.exec('DELETE FROM streaming_sessions');
  db.exec('DELETE FROM usage_counters');
  db.exec('DELETE FROM audit_records');

  await startServer();
  globalThis.fetch = (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === 'https://accounts.google.com/.well-known/openid-configuration') {
      return Promise.resolve(Response.json({ issuer: 'https://accounts.google.com',
        jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
        id_token_signing_alg_values_supported: ['RS256'],
        authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        token_endpoint: 'https://oauth2.googleapis.com/token',
        userinfo_endpoint: 'https://openidconnect.googleapis.com/v1/userinfo' }));
    }
    assert.strictEqual(url.origin, baseUrl, 'Unstubbed external requests are forbidden');
    return nativeFetch(input, options);
  };
});

// Each independent case receives a fresh real socket-peer rate-limit window.
// The limiter itself remains enabled and forwarded IP headers are never used.
let caseClock = Date.now();
test.beforeEach(t => {
  caseClock += 61_000;
  t.mock.timers.enable({ apis: ['Date'], now: caseClock });
});

test.after(async () => {
  globalThis.fetch = nativeFetch;
  await stopServer();
});

// --- TESTS ---

test('1. Product Auth (Register, Login, CSRF protection)', async () => {
  const email = `test_${Math.random()}@example.com`;
  const password = 'Password123!';
  const workspaceName = 'TestWorkspace';

  // Test Web registration
  const regRes = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, workspaceName })
  });

  if (regRes.status !== 201) {
    console.error('REGISTRATION FAILED:', regRes.status, await regRes.text());
  }

  assert.strictEqual(regRes.status, 201, 'Registration should succeed');
  const regBody = await regRes.json();
  assert.strictEqual(regBody.success, true);
  assert.ok(regBody.user.id);
  assert.strictEqual(regBody.user.email, email);
  assert.ok(regBody.workspace.id);

  const cookies = parseSetCookies(regRes.headers);
  assert.ok(cookies.session_id, 'Should set session_id cookie');
  assert.ok(cookies._csrf, 'Should set _csrf cookie');

  const workspaceId = regBody.workspace.id;
  db.run("UPDATE workspaces SET paystack_status = 'active', paid_until = ? WHERE id = ?", [
    new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    workspaceId
  ]);

  // Test duplicate registration rejection
  const dupRes = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, workspaceName })
  });
  assert.strictEqual(dupRes.status, 400, 'Duplicate registration preserves the public rejection contract');

  // Test login with valid credentials
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: config.APP_BASE_URL },
    body: JSON.stringify({ email, password })
  });
  assert.strictEqual(loginRes.status, 200, 'Login should succeed');
  const loginBody = await loginRes.json();
  assert.strictEqual(loginBody.success, true);

  const loginCookies = parseSetCookies(loginRes.headers);
  assert.ok(loginCookies.session_id);
  assert.ok(loginCookies._csrf);

  // Test CSRF Denial
  // Make mutating request without CSRF headers
  const linkNoCsrfRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${loginCookies.session_id}; _csrf=${loginCookies._csrf}`
    },
    body: JSON.stringify({ name: 'OBS-1' })
  });
  assert.strictEqual(linkNoCsrfRes.status, 403, 'Should reject mutating web request without X-CSRF-Token header');

  // Make mutating request with mismatched CSRF
  const linkMismatchedCsrfRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${loginCookies.session_id}; _csrf=${loginCookies._csrf}`,
      'X-CSRF-Token': 'wrong_csrf_token'
    },
    body: JSON.stringify({ name: 'OBS-1' })
  });
  assert.strictEqual(linkMismatchedCsrfRes.status, 403, 'Should reject mutating web request with mismatched CSRF');

  // Make mutating request with matching CSRF
  const linkSuccessRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${loginCookies.session_id}; _csrf=${loginCookies._csrf}`,
      'X-CSRF-Token': loginCookies._csrf
    },
    body: JSON.stringify({ name: 'OBS-1' })
  });
  assert.strictEqual(linkSuccessRes.status, 200, 'Should succeed with correct CSRF');
  const linkCodeBody = await linkSuccessRes.json();
  assert.ok(linkCodeBody.linkCode);

  const session = queryOne('SELECT * FROM auth_sessions WHERE user_id = ? AND csrf_secret = ?', [regBody.user.id, loginCookies._csrf]);
  assert.ok(session, 'Successful login creates a maintained framework session');
  assert.notEqual(loginCookies.session_id, session.token, 'Browser cookie is signed, not a raw session token');
  for (const cookie of [session.token, `${loginCookies.session_id}tampered`]) {
    assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: `session_id=${cookie}` } })).status, 401,
      'Unsigned or tampered framework tokens must not authenticate');
  }
  const logoutWithoutCsrf = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST', headers: { Origin: config.APP_BASE_URL, Cookie: `session_id=${loginCookies.session_id}; _csrf=${loginCookies._csrf}` }
  });
  assert.equal(logoutWithoutCsrf.status, 403);
  assert.ok(queryOne('SELECT id FROM auth_sessions WHERE id = ?', [session.id]), 'Rejected logout must not revoke the session');
  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST', headers: { Origin: config.APP_BASE_URL, Cookie: `session_id=${loginCookies.session_id}; _csrf=${loginCookies._csrf}`, 'X-CSRF-Token': loginCookies._csrf }
  });
  assert.equal(logout.status, 200);
  for (const name of ['session_id', '__Secure-session_id', '_csrf']) {
    assert.ok(logout.headers.getSetCookie().some(value => value.startsWith(`${name}=;`) && value.includes('Max-Age=0')),
      `Logout must clear ${name}, including retained legacy cookie aliases`);
  }
  assert.equal(queryOne('SELECT id FROM auth_sessions WHERE id = ?', [session.id]), undefined);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: `session_id=${loginCookies.session_id}` } })).status, 401,
    'A replayed signed cookie cannot revive a revoked framework session');
});

test('2. Tenant Isolation', async () => {
  // Register Tenant A
  const emailA = `tenantA_${Math.random()}@example.com`;
  const resA = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: emailA, password: 'Password123!', workspaceName: 'WorkspaceA' })
  });
  const bodyA = await resA.json();
  const cookiesA = parseSetCookies(resA.headers);

  // Register Tenant B
  const emailB = `tenantB_${Math.random()}@example.com`;
  const resB = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: emailB, password: 'Password123!', workspaceName: 'WorkspaceB' })
  });
  const bodyB = await resB.json();
  const cookiesB = parseSetCookies(resB.headers);

  // Tenant A attempts to access Tenant B's workspace endpoints
  const crossRes = await fetch(`${baseUrl}/api/workspaces/${bodyB.workspace.id}/devices`, {
    method: 'GET',
    headers: {
      'Cookie': `session_id=${cookiesA.session_id}; _csrf=${cookiesA._csrf}`
    }
  });

  assert.strictEqual(crossRes.status, 403, 'Cross-tenant access must be blocked with 403 Forbidden');
});

test('3. Workspace Role Denials', async () => {
  // Register Workspace with Owner
  const ownerEmail = `owner_${Math.random()}@example.com`;
  const oRes = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ownerEmail, password: 'Password123!', workspaceName: 'RoleTestWorkspace' })
  });
  const oBody = await oRes.json();
  const oCookies = parseSetCookies(oRes.headers);
  const workspaceId = oBody.workspace.id;

  // Framework-created and confirmed operator account, not a forged web cookie.
  const opEmail = `op_${Math.random()}@example.com`;
  const opRegistration = await registerVerified(baseUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: opEmail, password: 'Password123!', workspaceName: 'Operator account' })
  });
  assert.equal(opRegistration.status, 201);
  const opCookies = parseSetCookies(opRegistration.headers);

  // Owner adds user to workspace as "operator"
  const addOpRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/members`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${oCookies.session_id}; _csrf=${oCookies._csrf}`,
      'X-CSRF-Token': oCookies._csrf
    },
    body: JSON.stringify({ email: opEmail, role: 'operator' })
  });
  if (addOpRes.status !== 200) {
    console.error('addOpRes FAILED:', addOpRes.status, await addOpRes.text());
  }
  assert.strictEqual(addOpRes.status, 200);

  const opSessionId = opCookies.session_id;
  const opCsrf = opCookies._csrf;
  assert.equal((await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices`, {
    headers: { Cookie: `session_id=${opSessionId}` }
  })).status, 200, 'Operator is authenticated and a member before owner-only denial');

  // Operator tries to add another member (Owner-only route)
  const addByOpRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/members`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${opSessionId}; _csrf=${opCsrf}`,
      'X-CSRF-Token': opCsrf
    },
    body: JSON.stringify({ email: 'some@email.com', role: 'finance' })
  });
  assert.strictEqual(addByOpRes.status, 403, 'Operator should be denied access to owner-only endpoints');

  // Create Finance user
  const finEmail = `fin_${Math.random()}@example.com`;
  const finRegistration = await registerVerified(baseUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: finEmail, password: 'Password123!', workspaceName: 'Finance account' })
  });
  assert.equal(finRegistration.status, 201);
  const finCookies = parseSetCookies(finRegistration.headers);

  // Owner adds user to workspace as "finance"
  const addFinRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/members`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${oCookies.session_id}; _csrf=${oCookies._csrf}`,
      'X-CSRF-Token': oCookies._csrf
    },
    body: JSON.stringify({ email: finEmail, role: 'finance' })
  });
  assert.strictEqual(addFinRes.status, 200);

  const finSessionId = finCookies.session_id;
  const finCsrf = finCookies._csrf;
  const financeMe = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: `session_id=${finSessionId}` } });
  assert.equal(financeMe.status, 200);
  assert.ok((await financeMe.json()).memberships.some(m => m.workspace_id === workspaceId && m.role === 'finance'));

  // Finance tries to generate a device link code (Operator/Owner route)
  const linkByFinRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${finSessionId}; _csrf=${finCsrf}`,
      'X-CSRF-Token': finCsrf
    },
    body: JSON.stringify({ name: 'Finance-Device' })
  });
  assert.strictEqual(linkByFinRes.status, 403, 'Finance role must be denied access to device pairing routes');
});

test('4. Link Code Replay and Consuming', async () => {
  // Register
  const email = `lc_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'LinkCodeWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;
  db.run("UPDATE workspaces SET paystack_status = 'active', paid_until = ? WHERE id = ?", [
    new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    workspaceId
  ]);

  // Generate Link Code
  const codeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'OBS-Playout' })
  });
  const { linkCode } = await codeRes.json();

  // First Pair -> Succeeds
  const pair1Res = await fetch(`${baseUrl}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link_code: linkCode.toLowerCase().split('').join(' ') })
  });
  assert.strictEqual(pair1Res.status, 200, 'First pairing should accept normalized lowercase/spaced input');
  const pair1Body = await pair1Res.json();
  assert.ok(pair1Body.accessToken);

  // Second Pair (Replay) -> Fails with 400
  const pair2Res = await fetch(`${baseUrl}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link_code: linkCode })
  });
  assert.strictEqual(pair2Res.status, 400, 'Link code replay must fail');
});

test('5. Refresh Token Rotation and Replay Protection', async () => {
  // Pair device and obtain refresh token
  const email = `rt_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'RotationWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;
  db.run("UPDATE workspaces SET paystack_status = 'active', paid_until = ? WHERE id = ?", [
    new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    workspaceId
  ]);

  const codeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'OBS-Rotate' })
  });
  const { linkCode } = await codeRes.json();

  const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link_code: linkCode })
  });
  const pairBody = await pairRes.json();
  const originalRefreshToken = pairBody.refreshToken;

  // First Refresh -> Rotates refresh token successfully
  const refresh1Res = await fetch(`${baseUrl}/api/devices/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: originalRefreshToken })
  });
  assert.strictEqual(refresh1Res.status, 200, 'First refresh should succeed');
  const refresh1Body = await refresh1Res.json();
  assert.ok(refresh1Body.accessToken);
  assert.ok(refresh1Body.refreshToken);
  assert.notStrictEqual(refresh1Body.refreshToken, originalRefreshToken, 'Refresh token must be rotated');

  // Second Refresh with obsolete token (Replay Attack) -> Must fail 401
  const refresh2Res = await fetch(`${baseUrl}/api/devices/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: originalRefreshToken })
  });
  assert.strictEqual(refresh2Res.status, 401, 'Replayed refresh token must be rejected with 401 Unauthorized');
});

test('6. Revoked Device rejection', async () => {
  const email = `rev_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'RevokedDeviceWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;
  db.run("UPDATE workspaces SET paystack_status = 'active', paid_until = ? WHERE id = ?", [
    new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
    workspaceId
  ]);

  const codeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'OBS-Revoke' })
  });
  const { linkCode } = await codeRes.json();

  const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link_code: linkCode })
  });
  const { deviceId, accessToken } = await pairRes.json();
  const revokedIngestKey = `esk_${crypto.randomBytes(24).toString('base64url')}`;
  db.run('UPDATE devices SET ingest_key_hash = ?, ingest_key_last4 = ? WHERE id = ?', [
    crypto.createHash('sha256').update(revokedIngestKey).digest('hex'),
    revokedIngestKey.slice(-4),
    deviceId
  ]);

  // Revoke device from Owner dashboard
  const revokeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/${deviceId}/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  assert.strictEqual(revokeRes.status, 200, 'Revoke operation should succeed');

  // Both device API access and the persistent OBS ingest key are invalid after revocation.
  const bootstrapRes = await fetch(`${baseUrl}/api/device/bootstrap`, {
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });
  assert.strictEqual(bootstrapRes.status, 401, 'Revoked device API token must be rejected');
  const publishRes = await publishIngestKey(revokedIngestKey);
  assert.strictEqual(publishRes.status, 401, 'Revoked device ingest key must be rejected');
});

test('7. Entitlement Limits (Devices & Expiry)', async () => {
  const email = `ent_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'EntitlementsWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;

  // On Free/default plan, max_devices = 0.
  // Generate first link code -> Should deny on Free plan with 402
  const code1Res = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'Device-1' })
  });
  assert.strictEqual(code1Res.status, 402, 'Should deny generating link code on Free plan');

  await verifiedTestPayment(workspaceId);

  // After upgrade, generating first link code and pairing it succeeds!
  const code1UpgradeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'Device-1' })
  });
  assert.strictEqual(code1UpgradeRes.status, 200, 'Link code creation should succeed after upgrading subscription');
  const { linkCode: code1 } = await code1UpgradeRes.json();

  const pair1Res = await fetch(`${baseUrl}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link_code: code1 })
  });
  assert.strictEqual(pair1Res.status, 200);

  // Generate second link code now (upgrade sets max_devices = 3) -> Should succeed
  const code2UpgradeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'Device-2' })
  });
  assert.strictEqual(code2UpgradeRes.status, 200, 'Link code creation should succeed after upgrading subscription');
});

test('8. Max Destinations Limit', async () => {
  const email = `dest_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'DestinationsWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;
  const streamDevice = createActiveDeviceToken(workspaceId, 'limits');

  // Pro always permits exactly three concurrent destinations, regardless of
  // stale legacy limit columns. Four selected destinations must be rejected.
  const futurePaidUntil = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("UPDATE workspaces SET paystack_status = 'active', paid_until = ?, max_destinations = 1 WHERE id = ?", [futurePaidUntil, workspaceId]);

  // Custom RTMP is the implemented MVP destination type.
  const encryptedKey = cryptoUtils.encrypt('destination-secret', config.ENCRYPTION_SECRET);
  db.run("INSERT INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
    ['crt_limit_1', workspaceId, 'Custom One', 'rtmps://one.example/live', encryptedKey, new Date().toISOString()]);
  db.run("INSERT INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
    ['crt_limit_2', workspaceId, 'Custom Two', 'rtmps://two.example/live', encryptedKey, new Date().toISOString()]);
  for (const n of [3, 4]) {
    db.run("INSERT INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
      [`crt_limit_${n}`, workspaceId, `Custom ${n}`, 'rtmps://target.example/live', encryptedKey, new Date().toISOString()]);
  }

  const webStartRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/start`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ destinations: ['crt_limit_1'] })
  });
  assert.strictEqual(webStartRes.status, 410, 'Retired endpoint must not issue contribution credentials, even to authenticated owners');
  assert.ok(!(await webStartRes.json()).streamKey);

  // Preflight with four destinations must fail.
  const preflightRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/preflight`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ destinations: ['crt_limit_1', 'crt_limit_2', 'crt_limit_3', 'crt_limit_4'] })
  });
  assert.strictEqual(preflightRes.status, 400, 'Preflight with excess destinations must fail');
  const preflightBody = await preflightRes.json();
  assert.strictEqual(preflightBody.eligible, false);

  db.run("UPDATE custom_rtmp_targets SET selected = 0 WHERE id IN ('crt_limit_3', 'crt_limit_4')");

  // A Pro workspace can snapshot both selected destinations when OBS publishes.
  const ingest = await rotateDeviceIngestKey(workspaceId, streamDevice.deviceId, cookies);
  const publishRes = await publishIngestKey(ingest.streamKey);
  assert.strictEqual(publishRes.status, 200, 'Publishing with 2 destinations should succeed on Pro plan');
  const stream = await waitForValue(() => queryOne(
    "SELECT id FROM stream_sessions WHERE device_id = ? AND status = 'streaming' ORDER BY created_at DESC LIMIT 1",
    [streamDevice.deviceId]
  ));
  assert.strictEqual(queryOne(
    'SELECT COUNT(*) AS count FROM stream_session_destinations WHERE stream_session_id = ?',
    [stream.id]
  ).count, 2);
});

test('9. Usage Counters Tracking', async () => {
  const email = `usage_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'UsageWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;
  const streamDevice = createActiveDeviceToken(workspaceId, 'usage');

  // Upgrade workspace to avoid destination limit and set active subscription
  const futurePaidUntilUsage = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("UPDATE workspaces SET paystack_status = 'active', paid_until = ?, max_destinations = 5 WHERE id = ?", [futurePaidUntilUsage, workspaceId]);

  const usageKey = cryptoUtils.encrypt('usage-destination-secret', config.ENCRYPTION_SECRET);
  db.run("INSERT INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
    ['crt_usage', workspaceId, 'Usage Target', 'rtmps://usage.example/live', usageKey, new Date().toISOString()]);

  // Publishing the device's reusable key creates and starts the stream session.
  const ingest = await rotateDeviceIngestKey(workspaceId, streamDevice.deviceId, cookies);
  const publishRes = await publishIngestKey(ingest.streamKey);
  assert.strictEqual(publishRes.status, 200);
  const { id: streamId } = await waitForValue(() => queryOne(
    "SELECT id FROM stream_sessions WHERE device_id = ? AND status = 'streaming' ORDER BY created_at DESC LIMIT 1",
    [streamDevice.deviceId]
  ));

  // Stop stream session
  const stopRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/${streamId}/stop`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  assert.strictEqual(stopRes.status, 200);

  // Check usage counters database tables directly
  const sessionsCounter = queryOne(
    "SELECT value FROM usage_counters WHERE workspace_id = ? AND metric = 'stream_sessions_count'",
    [workspaceId]
  );
  assert.strictEqual(sessionsCounter.value, 1, 'Stream session count counter should be exactly 1');

  const hoursCounter = queryOne(
    "SELECT value FROM usage_counters WHERE workspace_id = ? AND metric = 'stream_hours'",
    [workspaceId]
  );
  assert.ok(hoursCounter.value >= 0, 'Stream hours tracking should be recorded');
});

test('10. Signed Webhook Rejection', async () => {
  // Test Paystack webhook signature rejection
  const invalidSigRes = await fetch(`${baseUrl}/api/billing/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-paystack-signature': '00'.repeat(64)
    },
    body: JSON.stringify({ event: 'subscription.disable' })
  });

  assert.strictEqual(invalidSigRes.status, 400, 'Invalid signature must be rejected with 400 Bad Request');

  const missingSigRes = await fetch(`${baseUrl}/api/billing/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ event: 'subscription.disable' })
  });

  assert.strictEqual(missingSigRes.status, 400, 'Missing signature must be rejected with 400 Bad Request');
});

test('10b. Paystack checkout initialization and hosted subscription management', async () => {
  const email = `paystack_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'PaystackWorkspace' })
  });
  assert.strictEqual(reg.status, 201);
  const { workspace } = await reg.json();
  const cookies = parseSetCookies(reg.headers);

  const originalFetch = globalThis.fetch;
  const paystackRequests = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (!url.startsWith('https://api.paystack.co/')) return originalFetch(input, options);
    paystackRequests.push({ url, options });
    if (url.includes('/plan/')) {
      return new Response(JSON.stringify({ status: true, data: {
        plan_code: process.env.PAYSTACK_PLAN_CODE, amount: 300000, currency: 'NGN', interval: 'monthly', domain: 'test'
      } }), { status: 200 });
    }
    if (url.endsWith('/transaction/initialize')) {
      return new Response(JSON.stringify({
        status: true,
        data: { reference: JSON.parse(options.body).reference, authorization_url: 'https://checkout.paystack.com/mock-checkout' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/subscription/SUB_mock/manage/link')) {
      return new Response(JSON.stringify({
        status: true,
        data: { link: 'https://paystack.com/manage/subscriptions/mock' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: false, message: 'Unexpected test URL' }), { status: 404 });
  };

  try {
    const authHeaders = {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    };
    const checkout = await originalFetch(`${baseUrl}/api/workspaces/${workspace.id}/billing/checkout`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.strictEqual(checkout.status, 200);
    assert.strictEqual((await checkout.json()).url, 'https://checkout.paystack.com/mock-checkout');

    const checkoutRequest = paystackRequests.find(request => request.url.endsWith('/transaction/initialize'));
    const checkoutBody = JSON.parse(checkoutRequest.options.body);
    assert.strictEqual(checkoutBody.email, email);
    assert.strictEqual(checkoutBody.plan, process.env.PAYSTACK_PLAN_CODE);
    assert.strictEqual(checkoutBody.metadata.workspace_id, workspace.id);
    assert.strictEqual(checkoutRequest.options.headers.Authorization, `Bearer ${process.env.PAYSTACK_SECRET_KEY}`);

    db.run('UPDATE workspaces SET paystack_subscription_id = ? WHERE id = ?', ['SUB_mock', workspace.id]);
    db.run(`INSERT INTO paystack_subscriptions (subscription_code,workspace_id,customer_code,plan_code,mode,status)
      VALUES (?,?,?,?,'test','active')`, ['SUB_mock', workspace.id, 'CUS_mock', process.env.PAYSTACK_PLAN_CODE]);
    const portal = await originalFetch(`${baseUrl}/api/workspaces/${workspace.id}/billing/portal`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.strictEqual(portal.status, 200);
    assert.strictEqual((await portal.json()).url, 'https://paystack.com/manage/subscriptions/mock');
    assert.ok(paystackRequests.some(request => request.url.endsWith('/subscription/SUB_mock/manage/link')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('10c. Direct Twitch OAuth connects with encrypted credentials and discovered targets', async () => {
  const email = `twitch_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'TwitchWorkspace' })
  });
  assert.strictEqual(reg.status, 201);
  const { workspace } = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const authHeaders = {
    'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
    'X-CSRF-Token': cookies._csrf
  };

  const oldEnvironment = {
    id: process.env.TWITCH_CLIENT_ID,
    secret: process.env.TWITCH_CLIENT_SECRET,
    redirect: process.env.TWITCH_REDIRECT_URI
  };
  process.env.TWITCH_CLIENT_ID = 'twitch_test_client';
  process.env.TWITCH_CLIENT_SECRET = 'twitch_test_secret';
  process.env.TWITCH_REDIRECT_URI = `${baseUrl}/api/providers/twitch/callback`;

  const originalExchange = providerOAuthClient.exchangeCode;
  const originalFetchTargets = providerOAuthClient.fetchTargets;
  providerOAuthClient.exchangeCode = async (provider, code, verifier) => {
    assert.strictEqual(provider, 'twitch');
    assert.strictEqual(code, 'mock_twitch_code');
    assert.ok(verifier);
    return { access_token: 'private_twitch_access_token', refresh_token: 'private_twitch_refresh_token', expires_in: 3600 };
  };
  providerOAuthClient.fetchTargets = async (provider, accessToken) => {
    assert.strictEqual(provider, 'twitch');
    assert.strictEqual(accessToken, 'private_twitch_access_token');
    return [{ id: 'channel_123', name: 'Emberstage Test Channel' }];
  };

  try {
    const connect = await fetch(`${baseUrl}/api/workspaces/${workspace.id}/providers/twitch/connect`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.strictEqual(connect.status, 200);
    const authorizationUrl = new URL((await connect.json()).authorizationUrl);
    assert.strictEqual(authorizationUrl.origin, 'https://id.twitch.tv');
    assert.strictEqual(authorizationUrl.searchParams.get('client_id'), 'twitch_test_client');
    assert.strictEqual(authorizationUrl.searchParams.get('code_challenge_method'), 'S256');
    const state = authorizationUrl.searchParams.get('state');
    assert.ok(state);

    const callback = await fetch(`${baseUrl}/api/providers/twitch/callback?code=mock_twitch_code&state=${encodeURIComponent(state)}`);
    assert.strictEqual(callback.status, 200);
    assert.match(await callback.text(), /Twitch Linked Successfully/);

    const connection = queryOne('SELECT * FROM provider_connections WHERE workspace_id = ? AND provider = ?', [workspace.id, 'twitch']);
    assert.ok(connection);
    assert.strictEqual(connection.status, 'connected');
    assert.doesNotMatch(connection.encrypted_tokens, /private_twitch/);
    const decrypted = JSON.parse(cryptoUtils.decrypt(connection.encrypted_tokens, process.env.ENCRYPTION_SECRET));
    assert.strictEqual(decrypted.access_token, 'private_twitch_access_token');
    assert.strictEqual(decrypted.refresh_token, 'private_twitch_refresh_token');

    const target = queryOne('SELECT * FROM provider_targets WHERE provider_connection_id = ?', [connection.id]);
    assert.strictEqual(target.external_id, 'channel_123');
    assert.strictEqual(target.name, 'Emberstage Test Channel');
    assert.strictEqual(queryOne('SELECT 1 AS present FROM oauth_states WHERE state = ?', [state]), undefined);
  } finally {
    providerOAuthClient.exchangeCode = originalExchange;
    providerOAuthClient.fetchTargets = originalFetchTargets;
    if (oldEnvironment.id === undefined) delete process.env.TWITCH_CLIENT_ID; else process.env.TWITCH_CLIENT_ID = oldEnvironment.id;
    if (oldEnvironment.secret === undefined) delete process.env.TWITCH_CLIENT_SECRET; else process.env.TWITCH_CLIENT_SECRET = oldEnvironment.secret;
    if (oldEnvironment.redirect === undefined) delete process.env.TWITCH_REDIRECT_URI; else process.env.TWITCH_REDIRECT_URI = oldEnvironment.redirect;
  }
});

test('11. Security and Edge Cases (Subscription Denial, Cross-provider State Rejection, Webhook Replay, No Plaintext Tokens, Persistence Config)', async () => {
  // 1. Subscription denial
  const email = `sec_test_${Math.random()}@example.com`;
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'Password123!', workspaceName: 'SecurityWorkspace' })
  });
  const body = await reg.json();
  const cookies = parseSetCookies(reg.headers);
  const workspaceId = body.workspace.id;

  // New workspace stripe_status is 'none'. Preflight should fail with 402
  const preflightRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/preflight`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ destinations: [] })
  });
  assert.strictEqual(preflightRes.status, 402, 'Preflight without active subscription must return 402 Payment Required');

  // 2. Cross-provider callback state rejection
  // Create an OAuth state for YouTube
  const stateToken = 'state_sec_test';
  db.run(
    'INSERT INTO oauth_states (state, workspace_id, provider, pkce_verifier, expires_at) VALUES (?, ?, ?, ?, ?)',
    [stateToken, workspaceId, 'youtube', 'verifier_sec', new Date(Date.now() + 60000).toISOString()]
  );

  // Send callback to Twitch route but with state bound to YouTube -> Must fail with 400
  const crossProviderRes = await fetch(`${baseUrl}/api/providers/twitch/callback?state=${stateToken}&code=auth_code`);
  assert.strictEqual(crossProviderRes.status, 400);
  const crossBody = await crossProviderRes.text();
  assert.match(crossBody, /Provider state mismatch/);

  // 3. Replay of a server-verified, workspace-bound payment.
  const webhookEvent = await verifiedTestPayment(workspaceId);

  // Second post with same event ID -> Should ack with duplicate message without re-applying state changes
  const webhookRes2 = await postPaystackWebhook(webhookEvent);
  assert.strictEqual(webhookRes2.status, 200);
  const webhookBody2 = await webhookRes2.json();
  assert.strictEqual(webhookBody2.duplicate, true);

  // 4. No plaintext access token
  // Generate a link code
  const codeRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices/link-code`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ name: 'SecurityDevice' })
  });
  const codeBody = await codeRes.json();
  const linkCode = codeBody.linkCode;

  // Pair device
  const pairRes = await fetch(`${baseUrl}/api/devices/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ link_code: linkCode })
  });
  const pairBody = await pairRes.json();
  const accessToken = pairBody.accessToken;

  // Query DB directly to verify access token is not stored as plaintext (id column must be the SHA-256 hash of accessToken)
  const sessionRecord = queryOne('SELECT * FROM device_sessions WHERE device_id = ?', [pairBody.deviceId]);
  assert.notStrictEqual(sessionRecord.id, accessToken, 'Device access token must never be stored plaintext at rest');
  const expectedHash = crypto.createHash('sha256').update(accessToken).digest('hex');
  assert.strictEqual(sessionRecord.id, expectedHash, 'Device session ID should be the SHA-256 hash of the access token');

  // 5. Restart persistence config
  // The database configuration uses default filename 'navecue.db' when DATABASE_URL is not set
  assert.strictEqual(config.DATABASE_URL, ':memory:', 'In test environments, config.DATABASE_URL should resolve to :memory: correctly');

  // 6. Device bearer token restricted to device-only routes
  // Try to access web-only route GET /api/workspaces/:workspaceId/devices using device access token in Authorization header
  const authHeaderRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/devices`, {
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });
  assert.strictEqual(authHeaderRes.status, 403, 'Device access token must be rejected on web-only endpoints');

  // Device-allowed route should succeed with the bearer token
  const bootstrapRes = await fetch(`${baseUrl}/api/device/bootstrap`, {
    headers: { 'Authorization': `Bearer ${accessToken}` }
  });
  assert.strictEqual(bootstrapRes.status, 200, 'Device access token must be accepted on device endpoints');
  const bootstrapBody = await bootstrapRes.json();
  assert.strictEqual(bootstrapBody.workspace.id, workspaceId, 'Bootstrap must return the workspace shape consumed by the streaming dock');
  assert.strictEqual(bootstrapBody.device.id, pairBody.deviceId, 'Bootstrap must return the paired device shape consumed by the streaming dock');

  // 7. Unrelated/unbound events cannot link customers or mutate paid access.
  const beforeUnboundEvents = queryOne('SELECT paystack_customer_code, paystack_status, paid_until FROM workspaces WHERE id = ?', [workspaceId]);
  const checkoutRes = await postPaystackWebhook({
    event: 'charge.success',
    data: {
      id: 900,
      reference: 'checkout_test_1',
      customer: { customer_code: 'CUS_checkout_test' },
      status: 'success',
      plan: { plan_code: 'PLN_unrelated' },
      metadata: { workspace_id: workspaceId }
    }
  });
  assert.strictEqual(checkoutRes.status, 200);

  assert.deepStrictEqual(queryOne('SELECT paystack_customer_code, paystack_status, paid_until FROM workspaces WHERE id = ?', [workspaceId]), beforeUnboundEvents);

  // Even a configured plan and active status are not proof of payment.
  const subCreatedRes = await postPaystackWebhook({
    event: 'subscription.create',
    data: {
      id: 901,
      subscription_code: 'SUB_checkout_test',
      customer: { customer_code: 'CUS_checkout_test' },
      status: 'active',
      plan: { plan_code: process.env.PAYSTACK_PLAN_CODE },
      metadata: { workspace_id: workspaceId }
    }
  });
  assert.strictEqual(subCreatedRes.status, 200);

  assert.deepStrictEqual(queryOne('SELECT paystack_customer_code, paystack_status, paid_until FROM workspaces WHERE id = ?', [workspaceId]), beforeUnboundEvents);

  // 8. Block provider OAuth when ENCRYPTION_SECRET is default/unset
  // Temporarily set default secret in config and process.env
  const originalSecret = process.env.ENCRYPTION_SECRET;
  const originalEnv = process.env.NODE_ENV;
  delete process.env.ENCRYPTION_SECRET;
  process.env.NODE_ENV = 'production';
  
  // Try to connect Twitch OAuth -> Must fail with 503
  const connectFailRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/providers/twitch/connect`, {
    method: 'POST',
    headers: {
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  assert.strictEqual(connectFailRes.status, 503, 'Should reject provider connect when using default secret in production/dev');
  
  // Restore original
  process.env.ENCRYPTION_SECRET = originalSecret;
  process.env.NODE_ENV = originalEnv;

  // 9. Target List, Selection, and Deselection
  // Verify twitch targets exist (created via previous tests or insert one directly)
  const targetId = 'pt_twitch_test';
  db.run(`INSERT INTO provider_connections (id, workspace_id, provider, encrypted_tokens, status, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`, ['pc_dummy', workspaceId, 'twitch', 'encrypted_tokens_mock', 'connected', new Date().toISOString()]);
  db.run(`INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, ?)`, [targetId, workspaceId, 'pc_dummy', 'twitch', 'ext_twitch', 'Twitch Channel', new Date().toISOString()]);

  // Try to preflight stream with this target ID (it's NOT selected yet) -> Must return 400
  const preflightUnselectedRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/preflight`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ destinations: [targetId] })
  });
  assert.strictEqual(preflightUnselectedRes.status, 400, 'Preflight with unselected target should return 400');
  const preflightUnselectedBody = await preflightUnselectedRes.json();
  assert.match(preflightUnselectedBody.error, /not available yet/);

  // Expose target list GET route -> Verify we can retrieve it
  const targetsRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/providers/targets`, {
    headers: {
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  assert.strictEqual(targetsRes.status, 200);
  const targetsList = await targetsRes.json();
  assert.ok(targetsList.length > 0);

  // Select target POST route -> Should succeed
  const selectRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/providers/targets/${targetId}/select`, {
    method: 'POST',
    headers: {
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  assert.strictEqual(selectRes.status, 200);

  assert.strictEqual(queryOne('SELECT selected FROM provider_targets WHERE id = ?', [targetId]).selected, 1);

  // Provider OAuth exists, but managed provider relay provisioning is intentionally not advertised yet.
  const preflightSelectedRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/preflight`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ destinations: [targetId] })
  });
  assert.strictEqual(preflightSelectedRes.status, 400);
  assert.match((await preflightSelectedRes.json()).error, /not available yet/);

  // Deselect target POST route -> Should succeed
  const deselectRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/providers/targets/${targetId}/deselect`, {
    method: 'POST',
    headers: {
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    }
  });
  assert.strictEqual(deselectRes.status, 200);
  assert.strictEqual(queryOne('SELECT selected FROM provider_targets WHERE id = ?', [targetId]).selected, 0);

  // Verifying it is deselected again
  const preflightDeselectedRes = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/streams/preflight`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`,
      'X-CSRF-Token': cookies._csrf
    },
    body: JSON.stringify({ destinations: [targetId] })
  });
  assert.strictEqual(preflightDeselectedRes.status, 400, 'Deselected target should fail preflight again');
});

test('12. Same-Origin Account Portal and Static Routes', async () => {
  // Test /app HTML retrieval
  const appHtmlRes = await fetch(`${baseUrl}/app`);
  assert.strictEqual(appHtmlRes.status, 200, '/app should return 200');
  assert.match(appHtmlRes.headers.get('content-type') || '', /text\/html/);
  const appHtmlBody = await appHtmlRes.text();
  assert.match(appHtmlBody, /<title>Emberstage Portal<\/title>/);
  assert.ok(appHtmlBody.indexOf('/app/sentry-browser.js') < appHtmlBody.indexOf('/app/app.js'));
  assert.match(appHtmlRes.headers.get('content-security-policy') || '', /connect-src 'self' https:\/\/o4512528699752448\.ingest\.de\.sentry\.io/);
  assert.match(appHtmlRes.headers.get('content-security-policy') || '', /worker-src 'self' blob:/);

  const sentryJsRes = await fetch(`${baseUrl}/app/sentry-browser.js`);
  assert.strictEqual(sentryJsRes.status, 200, '/app/sentry-browser.js should return 200');
  assert.match(sentryJsRes.headers.get('content-type') || '', /javascript/);
  assert.match(await sentryJsRes.text(), /Sentry/);

  // Test /app/app.js retrieval
  const appJsRes = await fetch(`${baseUrl}/app/app.js`);
  assert.strictEqual(appJsRes.status, 200, '/app/app.js should return 200');
  assert.match(appJsRes.headers.get('content-type') || '', /javascript/);

  // Test /app/app.css retrieval
  const appCssRes = await fetch(`${baseUrl}/app/app.css`);
  assert.strictEqual(appCssRes.status, 200, '/app/app.css should return 200');
  assert.match(appCssRes.headers.get('content-type') || '', /text\/css/);

  // Test 404 for arbitrary/invalid paths
  const invalidRes = await fetch(`${baseUrl}/app/nonexistent_file.json`);
  assert.strictEqual(invalidRes.status, 404, 'Arbitrary path should return 404');

  // Verify unauthenticated portal API boundaries
  const unauthorizedApiRes = await fetch(`${baseUrl}/api/workspaces`);
  assert.strictEqual(unauthorizedApiRes.status, 401, 'Unauthenticated workspace list should return 401');
});

test('12b. Streaming dock keeps pairing safe and never exposes persistent OBS credentials', async () => {
  const dockPath = new URL('../../streaming_dock.html', import.meta.url);
  const dockHtml = await readFile(dockPath, 'utf8');

  assert.match(dockHtml, /Pair <span>Emberstage<\/span> once/);
  assert.match(dockHtml, /link code/i);
  assert.match(dockHtml, /Open portal/);
  assert.match(dockHtml, /target="_blank" rel="noopener"/);
  assert.match(dockHtml, /Configure OBS once/);
  assert.match(dockHtml, /streams\/setup/);
  assert.doesNotMatch(dockHtml, /streams\/start/);
  assert.doesNotMatch(dockHtml, /Prepare Stream/);
  assert.doesNotMatch(dockHtml, /id="ingest-key"/);
  assert.doesNotMatch(dockHtml, /id="ingest-server"/);
  assert.doesNotMatch(dockHtml, /Control-Plane Base URL/);
  assert.doesNotMatch(dockHtml, /Device Access Token/);
  assert.doesNotMatch(dockHtml, /Device Refresh Token/);
  assert.doesNotMatch(dockHtml, /Restream-style/i);
});

test('13. Better Auth provider contract, browser state, and host binding', async (t) => {
  isolateAuthConfig(t, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI',
    'TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'AUTH_TWITCH_CLIENT_ID', 'AUTH_TWITCH_CLIENT_SECRET',
    'FACEBOOK_CLIENT_ID', 'FACEBOOK_CLIENT_SECRET',
    'NANGO_BASE_URL', 'NANGO_SECRET_KEY', 'NODE_ENV', 'APP_BASE_URL', 'ENCRYPTION_SECRET', 'HOST']);
  process.env.NODE_ENV = 'test';
  process.env.APP_BASE_URL = baseUrl;
  process.env.ENCRYPTION_SECRET = 'test-secret-key-must-be-long-and-secure-32-bytes!';
  const providers = ['google', 'facebook'];
  const readConfig = async () => {
    const response = await fetch(`${baseUrl}/api/auth/config`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  };
  for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'TWITCH_CLIENT_ID',
    'TWITCH_CLIENT_SECRET', 'FACEBOOK_CLIENT_ID', 'FACEBOOK_CLIENT_SECRET', 'NANGO_SECRET_KEY']) process.env[key] = 'synthetic-non-account-config';
  process.env.AUTH_TWITCH_CLIENT_ID = 'stale-direct-twitch-client';
  process.env.AUTH_TWITCH_CLIENT_SECRET = 'stale-direct-twitch-secret';
  process.env.GOOGLE_REDIRECT_URI = `${baseUrl}/api/auth/google/callback`;
  process.env.NANGO_BASE_URL = 'https://nango.invalid';
  for (const provider of providers) {
    assert.equal((await readConfig())[provider].enabled, false);
    const unavailable = await fetch(`${baseUrl}/api/auth/${provider}/start`, { redirect: 'manual' });
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).error, 'AUTH_PROVIDER_UNAVAILABLE');
    process.env[`AUTH_${provider.toUpperCase()}_CLIENT_ID`] = `${provider}-account-test-client`;
    process.env[`AUTH_${provider.toUpperCase()}_CLIENT_SECRET`] = `${provider}-synthetic-account-secret`;
  }
  const publicConfig = await readConfig();
  assert.equal(publicConfig.twitch, undefined, 'direct account config omits Twitch even when stale credentials exist');
  assert.equal((await fetch(`${baseUrl}/api/auth/twitch/start`, { redirect: 'manual' })).status, 404);
  for (const provider of providers) {
    assert.deepEqual(publicConfig[provider], { enabled: true, startUrl: `/api/auth/${provider}/start`, signupUrl: `/api/auth/${provider}/start?intent=signup` });
    assert.ok(!JSON.stringify(publicConfig).includes(process.env[`AUTH_${provider.toUpperCase()}_CLIENT_SECRET`]));
    const start = await fetch(`${baseUrl}/api/auth/${provider}/start?intent=signup`, { redirect: 'manual' });
    const startError = start.status === 302 ? '' : (await start.json()).error;
    assert.equal(start.status, 302, `${provider}: ${startError}`);
    assert.equal(start.headers.get('cache-control'), 'no-store');
    const authorization = new URL(start.headers.get('location'));
    assert.equal(authorization.origin, { google: 'https://accounts.google.com', facebook: 'https://www.facebook.com' }[provider]);
    assert.equal(authorization.searchParams.get('client_id'), `${provider}-account-test-client`);
    assert.equal(authorization.searchParams.get('redirect_uri'), `${baseUrl}/api/auth/callback/${provider}`);
    const scopes = authorization.searchParams.get('scope').split(/[ ,]+/);
    for (const scope of { google: ['openid', 'email', 'profile'], facebook: ['email', 'public_profile'] }[provider]) assert.ok(scopes.includes(scope));
    const state = authorization.searchParams.get('state');
    assert.ok(state);
    const stateRow = queryAll('SELECT * FROM auth_verifications').find(row => JSON.parse(row.value).oauthState === state);
    assert.ok(stateRow, 'Maintained framework stores OAuth state in its verification table');
    const stateData = JSON.parse(stateRow.value);
    assert.equal(stateData.requestSignUp, true);
    assert.equal(stateData.callbackURL, `${baseUrl}/app`);
    assert.ok(Date.parse(stateRow.expires_at) > Date.now());
    assert.ok(start.headers.getSetCookie().some(cookie => /HttpOnly/i.test(cookie) && /SameSite=Lax/i.test(cookie)), 'Framework state is signed and browser-bound');
    if (provider !== 'facebook') {
      assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorization.searchParams.get('code_challenge'), crypto.createHash('sha256').update(stateData.codeVerifier).digest('base64url'));
      if (provider === 'google') assert.equal(authorization.searchParams.get('nonce'), stateData.idTokenNonce);
    }
    const callback = await fetch(`${baseUrl}/api/auth/callback/${provider}?state=${encodeURIComponent(state)}&code=synthetic-code`, { redirect: 'manual' });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/app?error=AUTH_PROVIDER_FAILED');
    assert.ok(!parseSetCookies(callback.headers).session_id, 'Stolen state cannot issue a session or contact a provider');
    assert.ok(queryOne('SELECT id FROM auth_verifications WHERE id = ?', [stateRow.id]), 'Missing browser binding cannot consume another browser state');
    db.run('UPDATE auth_verifications SET value = ? WHERE id = ?', [JSON.stringify({ ...stateData, expiresAt: Date.now() - 1 }), stateRow.id]);
    const expired = await fetch(`${baseUrl}/api/auth/callback/${provider}?state=${encodeURIComponent(state)}&code=synthetic-code`, {
      headers: { Cookie: start.headers.getSetCookie().map(cookie => cookie.split(';')[0]).join('; ') }, redirect: 'manual'
    });
    assert.equal(expired.headers.get('location'), '/app?error=AUTH_PROVIDER_FAILED');
    assert.ok(!parseSetCookies(expired.headers).session_id);
    assert.equal(queryOne('SELECT id FROM auth_verifications WHERE id = ?', [stateRow.id]), undefined, 'Bound expired state is consumed and cannot be replayed');
    assert.equal(queryOne('SELECT COUNT(*) AS count FROM auth_accounts WHERE provider_id = ?', [provider]).count, 0);
    const forgedHost = await fetch(`${baseUrl}/api/auth/${provider}/start`, { headers: { Host: 'attacker.example', 'X-Forwarded-Host': 'attacker.example', 'X-Forwarded-Proto': 'https' }, redirect: 'manual' });
    assert.equal(forgedHost.status, 302);
    assert.equal(new URL(forgedHost.headers.get('location')).searchParams.get('redirect_uri'), `${baseUrl}/api/auth/callback/${provider}`);
    assert.equal((await fetch(`${baseUrl}/api/auth/${provider}/start`, { headers: { Origin: 'https://attacker.example' }, redirect: 'manual' })).status, 403);
  }
  const registration = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'provider-contract@example.com', password: 'Password123!', workspaceName: 'Provider contract' }) });
  assert.equal(registration.status, 201);
  const cookies = parseSetCookies(registration.headers);
  for (const provider of providers) {
    const signedIn = await fetch(`${baseUrl}/api/auth/${provider}/start`, { headers: { Cookie: `session_id=${cookies.session_id}` }, redirect: 'manual' });
    assert.equal(signedIn.status, 409);
    assert.equal((await signedIn.json()).error, 'AUTH_SIGNOUT_REQUIRED');
    delete process.env[`AUTH_${provider.toUpperCase()}_CLIENT_SECRET`];
    assert.equal((await readConfig())[provider].enabled, false);
    assert.equal((await fetch(`${baseUrl}/api/auth/${provider}/start`, { redirect: 'manual' })).status, 503);
  }
  process.env.NODE_ENV = 'development';
  process.env.APP_BASE_URL = 'https://hosted-emberstage.com';
  process.env.ENCRYPTION_SECRET = 'secure-non-default-master-secret-value-1234567890';
  assert.equal(config.HOST, '127.0.0.1');
  process.env.NODE_ENV = 'production';
  process.env.ENCRYPTION_SECRET = 'default-super-secret-emberstage-encryption-key-for-mvp-setup';
  assert.equal(config.HOST, '127.0.0.1');
  process.env.ENCRYPTION_SECRET = 'secure-non-default-master-secret-value-1234567890';
  assert.equal(config.HOST, '0.0.0.0');
});

test('13b. Retired Auth0 configuration and routes cannot authorize accounts', async (t) => {
  isolateAuthConfig(t);
  process.env.AUTH0_DOMAIN = 'auth0-test-domain.us.auth0.com';
  process.env.AUTH0_CLIENT_ID = 'auth0_mock_client_id';
  process.env.AUTH0_CLIENT_SECRET = 'auth0_mock_client_secret';
  process.env.AUTH0_REDIRECT_URI = `${baseUrl}/api/auth/auth0/callback`;
  const before = queryOne('SELECT COUNT(*) AS count FROM users').count;
  for (const domain of ['auth0-test-domain.us.auth0.com', 'https://malicious.auth0.com/', 'invalid domain.com']) {
    process.env.AUTH0_DOMAIN = domain;
    const response = await fetch(`${baseUrl}/api/auth/config`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.auth0, { enabled: false });
    assert.equal(body.google.enabled, false);
    assert.ok(!JSON.stringify(body).includes(process.env.AUTH0_CLIENT_SECRET));
    for (const path of ['/api/auth/auth0/start', '/api/auth/auth0/callback?code=synthetic&state=stolen', '/api/auth/callback/auth0?code=synthetic&state=stolen']) {
      const retired = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
      assert.equal(retired.status, 404);
      assert.equal(retired.headers.get('location'), null);
      assert.ok(!parseSetCookies(retired.headers).session_id);
    }
  }
  assert.equal(queryOne('SELECT COUNT(*) AS count FROM users').count, before);
  assert.equal(queryOne("SELECT COUNT(*) AS count FROM auth_accounts WHERE provider_id='auth0'").count, 0);
});

test('YouTube relay admission accepts configured selected targets and preserves safety gates', async (t) => {
  const wsId = 'ws_youtube_relay';
  const targetId = 'target_youtube_relay';
  const connectionId = 'connection_youtube_relay';
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, 'YouTube relay test', 'active', ?, ?)", [wsId, future, now]);
  await addVerifiedWorkspaceOwner(wsId);
  const { deviceId, token } = createActiveDeviceToken(wsId, 'youtube_relay');
  const key = crypto.randomBytes(24).toString('base64url');
  db.run('UPDATE devices SET ingest_key_hash = ? WHERE id = ?', [crypto.createHash('sha256').update(key).digest('hex'), deviceId]);
  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'youtube', 'connected', ?)", [connectionId, wsId, now]);
  db.run("INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, selected_broadcast_id, broadcast_snapshot, created_at) VALUES (?, ?, ?, 'youtube', 'test-channel', 'Test Channel', 1, 'mock-b-id', ?, ?)", [targetId, wsId, connectionId, JSON.stringify({id: 'mock-b-id', title: 'Test', boundStreamId: 'stream-id', lifeCycleStatus: 'ready'}), now]);
  let configured = true;
  t.mock.method(nangoClient, 'isConfigured', () => configured);
  const updateBroadcastMock = t.mock.method(nangoClient, 'updateYoutubeBroadcast', async (workspace, externalId, broadcastId, params) => {
    assert.equal(workspace, wsId);
    assert.equal(externalId, 'test-channel');
    assert.equal(broadcastId, 'mock-b-id');
    assert.deepEqual(params, { enableAutoStart: true });
    return { id: broadcastId };
  });
  const resolver = t.mock.method(nangoClient, 'resolveDestination', async (workspace, provider, externalId, broadcastId) => {
    assert.equal(workspace, wsId);
    assert.equal(provider, 'youtube');
    assert.equal(externalId, 'test-channel');
    assert.equal(broadcastId, 'mock-b-id');
    return { streamUrl: 'rtmp://youtube.test/live', streamKey: 'synthetic-youtube-key' };
  });
  const preflight = (destination = targetId) => fetch(`${baseUrl}/api/workspaces/${wsId}/streams/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ destinations: [destination] })
  });
  const rejectBoth = async (status) => {
    assert.equal((await preflight()).status, status);
    assert.equal((await publishIngestKey(key)).status, status);
    assert.equal(queryOne('SELECT COUNT(*) AS count FROM stream_sessions WHERE device_id = ?', [deviceId]).count, 0);
  };

  const listedTarget = async () => {
    const response = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/destinations`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'null' }
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(JSON.stringify(body).includes('synthetic-youtube-key'), false);
    return body.destinations.find(item => item.id === targetId);
  };

  configured = false;
  assert.equal((await listedTarget()).ready, false);
  await rejectBoth(400);
  configured = true;
  assert.equal((await listedTarget()).ready, true);
  assert.equal((await listedTarget()).status, 'ready');
  db.run("UPDATE workspaces SET paystack_status = 'suspended' WHERE id = ?", [wsId]);
  await rejectBoth(402);
  db.run("UPDATE workspaces SET paystack_status = 'active' WHERE id = ?", [wsId]);
  db.run('UPDATE provider_targets SET selected = 0 WHERE id = ?', [targetId]);
  await rejectBoth(400);
  db.exec('PRAGMA ignore_check_constraints = ON;');
  db.run("UPDATE provider_targets SET selected = 1, provider = 'unsupported' WHERE id = ?", [targetId]);
  assert.equal((await listedTarget()).ready, false);
  await rejectBoth(400);
  db.run("UPDATE provider_targets SET provider = 'youtube' WHERE id = ?", [targetId]);
  db.exec('PRAGMA ignore_check_constraints = OFF;');

  const otherWs = 'ws_youtube_other';
  db.run("INSERT INTO workspaces (id, name, created_at) VALUES (?, 'Other tenant', ?)", [otherWs, now]);
  db.run('UPDATE provider_targets SET workspace_id = ? WHERE id = ?', [otherWs, targetId]);
  await rejectBoth(400);
  db.run('UPDATE provider_targets SET workspace_id = ? WHERE id = ?', [wsId, targetId]);

  assert.equal((await preflight()).status, 200);
  assert.equal(resolver.mock.callCount(), 0, 'Preflight must not resolve stream credentials');
  try {
    assert.equal((await publishIngestKey(key)).status, 200);
    const destination = await waitForValue(() => {
      const d = queryOne("SELECT d.* FROM stream_session_destinations d JOIN stream_sessions s ON s.id = d.stream_session_id WHERE s.device_id = ? AND d.status = 'pending'", [deviceId]);
      if (!d) return null;
      const w = queryOne("SELECT COUNT(*) AS count FROM stream_workers WHERE stream_session_id = ?", [d.stream_session_id]);
      return w && w.count > 0 ? d : null;
    });
    assert.equal(destination.target_type, 'provider');
    assert.equal(destination.target_id, targetId);
    assert.equal(resolver.mock.callCount(), 1);
    assert.equal(updateBroadcastMock.mock.callCount(), 1);
    assert.equal(queryOne("SELECT COUNT(*) AS count FROM stream_workers WHERE stream_session_id = ? AND status = 'running'", [destination.stream_session_id]).count, 1);
  } finally {
    const stopped = await fetch(`${baseUrl}/api/streams/publish_done`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: key }).toString()
    });
    assert.equal(stopped.status, 200);
  }
  assert.equal(queryOne("SELECT COUNT(*) AS count FROM stream_sessions WHERE device_id = ? AND status != 'stopped'", [deviceId]).count, 0);
});

test('14. Emberstage Managed-Streaming MVP & Worker Manager Validation', async () => {
  // Set fake workers mode to true
  process.env.FAKE_WORKERS = 'true';

  // 1. Setup a test workspace, users, and credentials
    const wsId = 'ws_streaming_test';
    const devId = 'dev_streaming_test';
    
    const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    db.run("INSERT OR IGNORE INTO workspaces (id, name, paystack_status, paid_until, max_destinations, created_at) VALUES (?, 'Test Streaming Workspace', 'active', ?, 2, ?)", [wsId, future, new Date().toISOString()]);
    await addVerifiedWorkspaceOwner(wsId);
    const presentedKey = `esk_${crypto.randomBytes(24).toString('base64url')}`;
    const presentedKeyHash = crypto.createHash('sha256').update(presentedKey).digest('hex');
    db.run("INSERT OR IGNORE INTO devices (id, workspace_id, name, status, ingest_key_hash, ingest_key_last4, ingest_key_rotated_at, created_at) VALUES (?, ?, 'Test Device', 'active', ?, ?, ?, ?)", [
      devId,
      wsId,
      presentedKeyHash,
      presentedKey.slice(-4),
      new Date().toISOString(),
      new Date().toISOString()
    ]);

    const accessToken = 'device-token-123';
    const accessTokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');
    db.run(
      `INSERT INTO device_sessions (id, device_id, refresh_token_hash, expires_at, refresh_token_expires_at, created_at)
       VALUES (?, ?, 'mock-refresh-hash', ?, ?, ?)`,
      [accessTokenHash, devId, new Date(Date.now() + 86400000).toISOString(), new Date(Date.now() + 86400000).toISOString(), new Date().toISOString()]
    );

    // 2. Add custom targets and provider targets
    const customTargetId1 = 'crt_target1';
    const customTargetId2 = 'crt_target2';
    
    // Encrypt the stream keys
    const encKey1 = cryptoUtils.encrypt('secret_stream_key_1', config.ENCRYPTION_SECRET);
    const encKey2 = cryptoUtils.encrypt('secret_stream_key_2', config.ENCRYPTION_SECRET);

    db.run("INSERT OR IGNORE INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, 'Custom 1', 'rtmp://custom1.com/live', ?, 1, ?)", [customTargetId1, wsId, encKey1, new Date().toISOString()]);
    db.run("INSERT OR IGNORE INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, 'Custom 2', 'rtmp://custom2.com/live', ?, 1, ?)", [customTargetId2, wsId, encKey2, new Date().toISOString()]);

    // 3. Test Device Endpoint: GET Destinations (ensure credentials redacted)
    const destRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/destinations`, {
      headers: {
        'Authorization': 'Bearer device-token-123'
      }
    });
    assert.strictEqual(destRes.status, 200);
    const destData = await destRes.json();
    assert.ok(destData.success);
    assert.strictEqual(destData.destinations.length, 2);
    
    // Check credential redaction: Ensure stream keys/secrets are never returned
    for (const d of destData.destinations) {
      assert.strictEqual(d.stream_key, undefined);
      assert.strictEqual(d.encrypted_stream_key, undefined);
    }

    // 4. Test Preflight check endpoint
    const preflightRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/preflight`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer device-token-123',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ destinations: [customTargetId1, customTargetId2] })
    });
    assert.strictEqual(preflightRes.status, 200);
    const preflightData = await preflightRes.json();
    assert.ok(preflightData.eligible);

    // 5. The retired session-key endpoint no longer issues credentials.
    const retiredStartRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/start`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer device-token-123' }
    });
    assert.strictEqual(retiredStartRes.status, 403, 'Web-only tombstone still rejects device bearer credentials');
    assert.ok(!(await retiredStartRes.json()).streamKey);

    // 5b. NGINX on_publish authenticates the persistent device key and creates the stream.
    const publishRes = await fetch(`${baseUrl}/api/streams/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ name: presentedKey }).toString()
    });
    assert.strictEqual(publishRes.status, 200);
    const publishData = await publishRes.json();
    assert.ok(publishData.success);

    const dbSession = await waitForValue(() => queryOne(
      "SELECT * FROM stream_sessions WHERE device_id = ? AND status = 'streaming' ORDER BY created_at DESC LIMIT 1",
      [devId]
    ));
    const streamSessionId = dbSession.id;
    assert.ok(dbSession.started_at);
    assert.strictEqual(dbSession.stream_key_hash, crypto.createHash('sha256').update(presentedKey).digest('hex'));

    const dbDestinations = queryAll("SELECT * FROM stream_session_destinations WHERE stream_session_id = ?", [streamSessionId]);
    assert.strictEqual(dbDestinations.length, 2);

    // A duplicate publish callback is idempotent for the same active device stream.
    const duplicatePublishRes = await publishIngestKey(presentedKey);
    assert.strictEqual(duplicatePublishRes.status, 200);
    assert.strictEqual(queryOne(
      "SELECT COUNT(*) AS count FROM stream_sessions WHERE device_id = ? AND status = 'streaming'",
      [devId]
    ).count, 1);

    // Test on_publish reject with wrong key
    const publishRejectRes = await fetch(`${baseUrl}/api/streams/publish`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ name: 'wrong-key-123' }).toString()
    });
    assert.strictEqual(publishRejectRes.status, 401);

    // NGINX authorizes first; relays start automatically once the publisher exists.
    await waitForValue(() => queryOne(
      "SELECT id FROM stream_workers WHERE stream_session_id = ? AND status = 'running' LIMIT 1",
      [streamSessionId]
    ));

    const statusRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/${streamSessionId}/status`, {
      headers: { 'Authorization': 'Bearer device-token-123' }
    });
    assert.strictEqual(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.strictEqual(statusData.stream.status, 'streaming');

    // Verify session state in database is now streaming
    const dbSessionActive = queryOne("SELECT * FROM stream_sessions WHERE id = ?", [streamSessionId]);
    assert.strictEqual(dbSessionActive.status, 'streaming');
    assert.ok(dbSessionActive.started_at);

    const dbDestinationsActive = queryAll("SELECT * FROM stream_session_destinations WHERE stream_session_id = ?", [streamSessionId]);
    assert.strictEqual(dbDestinationsActive[0].status, 'pending');

    // Verify workers running in database
    const dbWorkers = queryAll("SELECT * FROM stream_workers WHERE stream_session_id = ?", [streamSessionId]);
    assert.strictEqual(dbWorkers.length, 2);
    assert.strictEqual(dbWorkers[0].status, 'running');

    // 5d. Test Device CORS preflight request (OPTIONS) with Origin: null
    const corsPreflightRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/${streamSessionId}/status`, {
      method: 'OPTIONS',
      headers: {
        'Origin': 'null',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Content-Type, Authorization'
      }
    });
    assert.strictEqual(corsPreflightRes.status, 204);
    assert.strictEqual(corsPreflightRes.headers.get('Access-Control-Allow-Origin'), 'null');
    assert.strictEqual(corsPreflightRes.headers.get('Access-Control-Allow-Methods'), 'GET, POST, DELETE, OPTIONS');

    // Test actual Device fetch with Origin: null
    const corsFetchRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/destinations`, {
      method: 'GET',
      headers: {
        'Origin': 'null',
        'Authorization': 'Bearer device-token-123'
      }
    });
    assert.strictEqual(corsFetchRes.status, 200);
    assert.strictEqual(corsFetchRes.headers.get('Access-Control-Allow-Origin'), 'null');

    const arbitraryOriginRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/destinations`, {
      headers: {
        'Origin': 'https://attacker.example',
        'Authorization': 'Bearer device-token-123'
      }
    });
    assert.strictEqual(arbitraryOriginRes.status, 403);

    // Test non-device (web/admin/auth) route with Origin: null should be rejected with 403 Forbidden
    const webRejectRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Origin': 'null',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email: 'test@example.com', password: 'password' })
    });
    assert.strictEqual(webRejectRes.status, 403);

    // 5e. Test NGINX on_publish_done callback stopping the session idempotently
    const doneRes = await fetch(`${baseUrl}/api/streams/publish_done`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams({ name: presentedKey }).toString()
    });
    assert.strictEqual(doneRes.status, 200);
    const doneData = await doneRes.json();
    assert.ok(doneData.success);

    // Verify database state is stopped and workers are stopped
    const dbSessionDone = queryOne("SELECT * FROM stream_sessions WHERE id = ?", [streamSessionId]);
    assert.strictEqual(dbSessionDone.status, 'stopped');

    const dbWorkersDone = queryAll("SELECT * FROM stream_workers WHERE stream_session_id = ?", [streamSessionId]);
    assert.strictEqual(dbWorkersDone.every(w => w.status === 'stopped'), true);

    // Test stop endpoint can be called (should return 400 since already stopped)
    const stopRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/${streamSessionId}/stop`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer device-token-123'
      }
    });
    assert.strictEqual(stopRes.status, 400);
});

test('YouTube Broadcast Flow Contract and Edge Cases', async (t) => {
  process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT EXCEPTION IN TEST RUNNER PROCESS:', err);
  });
  process.on('unhandledRejection', (err) => {
    console.error('UNHANDLED REJECTION IN TEST RUNNER PROCESS:', err);
  });

  const wsId = 'ws_yt_flow';
  const targetId = 'target_yt_flow';
  const connectionId = 'connection_yt_flow';
  const now = new Date().toISOString();

  // Insert workspace
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, 'YT Flow Test', 'active', ?, ?)", [wsId, future, now]);

  const registration = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'yt_owner@example.com', password: 'Password123!', workspaceName: 'YouTube owner' }) });
  assert.equal(registration.status, 201);
  const userId = (await registration.json()).user.id;
  const cookies = parseSetCookies(registration.headers);
  const sessionId = cookies.session_id;
  const csrfSecret = cookies._csrf;
  db.run("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [wsId, userId]);

  const webHeaders = {
    'Cookie': `session_id=${sessionId}; _csrf=${csrfSecret}`,
    'X-CSRF-Token': csrfSecret
  };

  const { deviceId, token: deviceToken } = createActiveDeviceToken(wsId, 'yt_flow');
  const key = crypto.randomBytes(24).toString('base64url');
  const keyHash = crypto.createHash('sha256').update(key).digest('hex');
  db.run('UPDATE devices SET ingest_key_hash = ?, link_code = ?, ingest_key_last4 = ?, ingest_key_rotated_at = ? WHERE id = ?', [keyHash, 'CODE123', 'xxxx', now, deviceId]);

  // Insert provider target
  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'youtube', 'connected', ?)", [connectionId, wsId, now]);
  db.run(`
    INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at)
    VALUES (?, ?, ?, 'youtube', 'yt-external-id', 'My YouTube Channel', 1, ?)
  `, [targetId, wsId, connectionId, now]);

  // Mock NangoClient
  const mockIsConfigured = t.mock.method(nangoClient, 'isConfigured', () => true);

  const mockBroadcasts = [
    {
      id: 'b-existing-1',
      title: 'Existing Live Broadcast',
      description: 'Cool description',
      privacyStatus: 'private',
      lifeCycleStatus: 'ready',
      boundStreamId: 'stream-1',
      scheduledStartTime: now,
      latencyPreference: 'normal',
      categoryId: '22',
      thumbnailUrl: null
    }
  ];

  const mockGetYoutubeBroadcasts = t.mock.method(nangoClient, 'getYoutubeBroadcasts', async () => {
    return mockBroadcasts;
  });

  const mockCreateYoutubeBroadcast = t.mock.method(nangoClient, 'createYoutubeBroadcast', async (workspace, extId, params) => {
    return {
      id: 'b-new-created',
      snippet: {
        title: params.title,
        description: params.description,
        scheduledStartTime: params.scheduledStartTime || now,
        categoryId: params.categoryId
      },
      status: {
        privacyStatus: params.privacyStatus
      },
      contentDetails: {
        latencyPreference: params.latencyPreference || 'normal',
        boundStreamId: 'stream-new-bound'
      }
    };
  });

  const mockUpdateYoutubeBroadcast = t.mock.method(nangoClient, 'updateYoutubeBroadcast', async (workspace, extId, bId, params) => {
    return {
      id: bId,
      snippet: {
        title: params.title || 'Updated Title',
        description: params.description || 'Updated Description',
        categoryId: params.categoryId
      },
      status: {
        privacyStatus: params.privacyStatus
      },
      contentDetails: {
        latencyPreference: params.latencyPreference || 'normal',
        boundStreamId: 'stream-1'
      }
    };
  });

  const mockUploadYoutubeThumbnail = t.mock.method(nangoClient, 'uploadYoutubeThumbnail', async () => {});

  const mockTransitionYoutubeBroadcast = t.mock.method(nangoClient, 'transitionYoutubeBroadcast', async (workspace, extId, bId, status) => {
    return {
      id: bId,
      snippet: { title: 'Broadcast Title' },
      status: { privacyStatus: 'private', lifeCycleStatus: status === 'live' ? 'live' : 'complete' },
      contentDetails: { boundStreamId: 'stream-1' }
    };
  });

  // Mock youtubeApiRequest to bypass background setup checks in Setup endpoint if it invokes them
  const mockYoutubeApiRequest = t.mock.method(nangoClient, 'youtubeApiRequest', async (workspace, path) => {
    if (path.includes('/liveBroadcasts')) {
      return {
        items: [{
          id: 'b-existing-1',
          status: { lifeCycleStatus: 'ready' },
          contentDetails: { boundStreamId: 'stream-1' }
        }]
      };
    }
    if (path.includes('/liveStreams')) {
      return {
        items: [{
          id: 'stream-1',
          status: { streamStatus: 'active', healthStatus: { status: 'good' } }
        }]
      };
    }
    return { items: [] };
  });

  // 1. GET broadcasts
  const getBRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts`, {
    headers: { Authorization: `Bearer ${deviceToken}` }
  });
  assert.strictEqual(getBRes.status, 200);
  const getBData = await getBRes.json();
  assert.ok(getBData.success);
  assert.deepEqual(getBData.broadcasts, mockBroadcasts);

  // 2. POST create broadcast
  const createBRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'New Broadcast Title',
      description: 'New Broadcast Desc',
      privacyStatus: 'private',
      latencyPreference: 'low',
      categoryId: '10'
    })
  });
  if (createBRes.status !== 200) {
    console.error('FAILED createBRes:', await createBRes.text());
  }
  assert.strictEqual(createBRes.status, 200);
  const createBData = await createBRes.json();
  assert.ok(createBData.success);
  assert.strictEqual(createBData.broadcast.id, 'b-new-created');
  assert.strictEqual(createBData.broadcast.title, 'New Broadcast Title');
  assert.strictEqual(createBData.broadcast.latencyPreference, 'low');

  // Verify DB got updated with selected_broadcast_id
  const targetCheck = queryOne('SELECT selected_broadcast_id, broadcast_snapshot FROM provider_targets WHERE id = ?', [targetId]);
  assert.strictEqual(targetCheck.selected_broadcast_id, 'b-new-created');
  assert.ok(targetCheck.broadcast_snapshot);

  // 3. POST select broadcast
  const selectBRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts/select`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ broadcastId: 'b-existing-1' })
  });
  assert.strictEqual(selectBRes.status, 200);
  const selectBData = await selectBRes.json();
  assert.ok(selectBData.success);
  assert.strictEqual(selectBData.broadcast.id, 'b-existing-1');

  // 4. POST update broadcast
  const updateBRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts/update`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Brand New Title',
      description: 'Brand New Desc'
    })
  });
  assert.strictEqual(updateBRes.status, 200);
  const updateBData = await updateBRes.json();
  assert.ok(updateBData.success);
  assert.strictEqual(updateBData.broadcast.title, 'Brand New Title');

  // 5. POST thumbnail too large (> 2MB)
  const tooLargeBase64 = 'A'.repeat(3 * 1024 * 1024);
  const thTooLargeRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts/thumbnail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: 'image/jpeg', dataBase64: tooLargeBase64 })
  });
  assert.strictEqual(thTooLargeRes.status, 400);

  // POST thumbnail safe size (< 2MB)
  const safeBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const thSafeRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts/thumbnail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contentType: 'image/png', dataBase64: safeBase64 })
  });
  assert.strictEqual(thSafeRes.status, 200);

  // 6. POST transition broadcast
  const transRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts/transition`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'live' })
  });
  assert.strictEqual(transRes.status, 200);

  // 7. GET setup
  const setupRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/setup`, {
    headers: { Authorization: `Bearer ${deviceToken}` }
  });
  assert.strictEqual(setupRes.status, 200);
  const setupData = await setupRes.json();
  assert.ok(setupData.success);
  assert.ok(setupData.ingestServer);
  assert.ok(setupData.devices.length > 0);
  assert.ok(setupData.destinations.length > 0);
  const destYt = setupData.destinations.find(d => d.id === targetId);
  assert.ok(destYt);
  assert.strictEqual(destYt.broadcast.id, 'b-existing-1');
  for (const device of setupData.devices) {
    for (const field of ['link_code', 'ingest_key_hash', 'refresh_token_hash']) {
      assert.equal(Object.hasOwn(device, field), false, `setup must not expose ${field}`);
    }
  }

  // 8. Test Conflict (active streaming session)
  // Let's publish first
  const pubRes = await fetch(`${baseUrl}/api/streams/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: key, clientid: 'my-unique-client-123' })
  });
  assert.strictEqual(pubRes.status, 200);

  // Wait a moment for preflight and streaming activation
  const activeSession = await waitForValue(() => {
    const s = queryOne("SELECT * FROM stream_sessions WHERE device_id = ? AND status IN ('reserved', 'streaming')", [deviceId]);
    return s;
  });
  assert.ok(activeSession);

  // Try to deselect target while active -> should return 409
  const deselRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/deselect`, {
    method: 'POST',
    headers: { ...webHeaders }
  });
  assert.strictEqual(deselRes.status, 409);

  // Try to create/select/update broadcast while active -> should return 409
  const selectActiveRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${targetId}/broadcasts/select`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ broadcastId: 'b-existing-1' })
  });
  assert.strictEqual(selectActiveRes.status, 409);

  // 9. NGINX stale clientid publish_done callback
  // Try sending a publish_done with a different clientid (stale)
  const staleDoneRes = await fetch(`${baseUrl}/api/streams/publish_done`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: key, clientid: 'stale-client-999' })
  });
  assert.strictEqual(staleDoneRes.status, 200);
  const staleData = await staleDoneRes.json();
  assert.strictEqual(staleData.message, 'Stale done callback ignored (clientid mismatch)');

  // Stream session should still be active
  const checkActiveSession = queryOne("SELECT * FROM stream_sessions WHERE id = ?", [activeSession.id]);
  assert.notStrictEqual(checkActiveSession.status, 'stopped');

  // Now send publish_done with matching clientid -> should stop the session
  const validDoneRes = await fetch(`${baseUrl}/api/streams/publish_done`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: key, clientid: 'my-unique-client-123' })
  });
  assert.strictEqual(validDoneRes.status, 200);
  const validData = await validDoneRes.json();
  assert.strictEqual(validData.message, 'Session stopped and workers terminated');

  // Verify session is now stopped
  const checkStoppedSession = queryOne("SELECT * FROM stream_sessions WHERE id = ?", [activeSession.id]);
  assert.strictEqual(checkStoppedSession.status, 'stopped');

  // The next broadcast must not be replaced by the previous session snapshot.
  const nextBroadcast = { ...mockBroadcasts[0], id: 'b-next', title: 'Next broadcast' };
  db.run('UPDATE provider_targets SET selected_broadcast_id = ?, broadcast_snapshot = ? WHERE id = ?',
    [nextBroadcast.id, JSON.stringify(nextBroadcast), targetId]);
  // A stored active flag without a progressing process is not delivery proof.
  db.run("UPDATE stream_session_destinations SET status = 'active' WHERE stream_session_id = ?", [activeSession.id]);
  const { workerManager } = await import('../src/worker-manager.js');
  t.mock.method(workerManager, 'getDeliveryStatus', () => null);
  const nextSetupRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/setup`, {
    headers: { Authorization: `Bearer ${deviceToken}`, Origin: 'null' }
  });
  assert.equal(nextSetupRes.status, 200);
  assert.equal(nextSetupRes.headers.get('access-control-allow-origin'), 'null');
  const nextSetup = await nextSetupRes.json();
  const nextDestination = nextSetup.destinations.find(d => d.id === targetId);
  assert.equal(nextDestination.broadcast.id, 'b-next');
  assert.equal(nextDestination.delivery.relayState, 'stopped');
  const broadcastRequests = mockYoutubeApiRequest.mock.calls.filter(call => call.arguments[1].includes('/liveBroadcasts'));
  assert.match(broadcastRequests.at(-1).arguments[1], /id=b-next$/);
});

test('YouTube Auto-start and Admission Edge Cases', async (t) => {
  const wsId = 'ws_youtube_autostart';
  const targetId = 'target_youtube_autostart';
  const connectionId = 'connection_youtube_autostart';
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, 'YouTube autostart test', 'active', ?, ?)", [wsId, future, now]);
  await addVerifiedWorkspaceOwner(wsId);
  
  const { deviceId, token } = createActiveDeviceToken(wsId, 'youtube_autostart');
  const key = crypto.randomBytes(24).toString('base64url');
  db.run('UPDATE devices SET ingest_key_hash = ? WHERE id = ?', [crypto.createHash('sha256').update(key).digest('hex'), deviceId]);
  
  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'youtube', 'connected', ?)", [connectionId, wsId, now]);
  
  db.run(`INSERT INTO provider_targets 
    (id, workspace_id, provider_connection_id, provider, external_id, name, selected, selected_broadcast_id, broadcast_snapshot, created_at) 
    VALUES (?, ?, ?, 'youtube', 'autostart-channel', 'Autostart Channel', 1, 'autostart-b-id', ?, ?)`
    , [targetId, wsId, connectionId, JSON.stringify({id: 'autostart-b-id', title: 'Test Autostart', boundStreamId: 'stream-id-1', lifeCycleStatus: 'ready'}), now]
  );

  let updateBroadcastCalled = false;
  let updateParams = null;
  const activationOrder = [];
  t.mock.method(nangoClient, 'isConfigured', () => true);
  t.mock.method(nangoClient, 'updateYoutubeBroadcast', async (workspace, externalId, broadcastId, params) => {
    activationOrder.push('auto-start');
    assert.equal(broadcastId, 'autostart-b-id');
    updateBroadcastCalled = true;
    updateParams = params;
    return { id: broadcastId };
  });

  t.mock.method(nangoClient, 'resolveDestination', async (workspace, provider, externalId, broadcastId) => {
    activationOrder.push('resolve');
    assert.equal(broadcastId, 'autostart-b-id');
    return { streamUrl: 'rtmp://youtube.test/live', streamKey: 'synthetic-youtube-key' };
  });

  // 1. Admission: Disconnected Provider Target rejection
  db.run("UPDATE provider_connections SET status = 'disconnected' WHERE id = ?", [connectionId]);
  const preflightRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ destinations: [targetId] })
  });
  assert.equal(preflightRes.status, 400);
  const preflightData = await preflightRes.json();
  assert.match(preflightData.error, /disconnected/);

  // Restore connection
  db.run("UPDATE provider_connections SET status = 'connected' WHERE id = ?", [connectionId]);

  // 2. Admission: Completed broadcast rejection
  db.run('UPDATE provider_targets SET broadcast_snapshot = ? WHERE id = ?', [JSON.stringify({id: 'autostart-b-id', title: 'Test Autostart', boundStreamId: 'stream-id-1', lifeCycleStatus: 'complete'}), targetId]);
  const preflightRes2 = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ destinations: [targetId] })
  });
  assert.equal(preflightRes2.status, 400);
  const preflightData2 = await preflightRes2.json();
  assert.match(preflightData2.error, /completed/);

  // Restore snapshot to ready
  db.run('UPDATE provider_targets SET broadcast_snapshot = ? WHERE id = ?', [JSON.stringify({id: 'autostart-b-id', title: 'Test Autostart', boundStreamId: 'stream-id-1', lifeCycleStatus: 'ready'}), targetId]);

  // 3. Admission: Cross-channel / missing broadcast is handled. Let's start the stream session with a valid snapshot.
  const preflightRes3 = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ destinations: [targetId] })
  });
  assert.equal(preflightRes3.status, 200);

  // Reserve and publish to trigger activation
  const publishRes = await publishIngestKey(key);
  assert.equal(publishRes.status, 200);

  // Wait for activation to be complete
  const destination = await waitForValue(() => {
    const d = queryOne("SELECT d.* FROM stream_session_destinations d JOIN stream_sessions s ON s.id = d.stream_session_id WHERE s.device_id = ? AND d.status = 'pending'", [deviceId]);
    if (!d) return null;
    const w = queryOne("SELECT COUNT(*) AS count FROM stream_workers WHERE stream_session_id = ?", [d.stream_session_id]);
    return w && w.count > 0 ? d : null;
  });

  assert.ok(destination);
  // Verify that updateYoutubeBroadcast was called with enableAutoStart: true BEFORE starting
  assert.equal(updateBroadcastCalled, true);
  assert.equal(updateParams.enableAutoStart, true);
  assert.deepEqual(activationOrder, ['resolve', 'auto-start']);

  // Verify "no early live status inference" - status is 'pending', not 'active'
  assert.equal(destination.status, 'pending');

  // Stop the session
  await fetch(`${baseUrl}/api/streams/publish_done`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: key })
  });
});

test('Facebook streaming integration: discovery, preflight, publish, start, stop, and clean up failures', async () => {
  const wsId = 'ws-fb-test';
  const connectionId = 'pc-fb-test';
  const targetId = 'pt-fb-test';
  const key = 'stream_key_fb_test';
  const now = new Date().toISOString();

  // Create workspace, device, connection, target
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, 'Facebook Test Workspace', 'active', ?, ?)", [wsId, future, now]);
  const { deviceId, token: deviceToken } = createActiveDeviceToken(wsId, 'fb_device');
  db.run('UPDATE devices SET ingest_key_hash = ? WHERE id = ?', [crypto.createHash('sha256').update(key).digest('hex'), deviceId]);

  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'facebook', 'connected', ?)", [connectionId, wsId, now]);
  db.run('INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)', [targetId, wsId, connectionId, 'facebook', 'page-123', 'FB Page 123', now]);

  // Authenticate web client for this workspace
  const registration = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'fbuser@example.test', password: 'Password123!', workspaceName: 'Facebook owner' }) });
  assert.equal(registration.status, 201);
  const userId = (await registration.json()).user.id;
  const cookies = parseSetCookies(registration.headers);
  const userToken = cookies.session_id;
  const csrfSecret = cookies._csrf;
  db.run('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)', [wsId, userId, 'owner']);

  // Mock facebook APIs on nangoClient
  const originalIsConfigured = nangoClient.isConfigured;
  const originalResolve = nangoClient.resolveDestination;
  const originalEnd = nangoClient.endFacebookLiveVideo;
  const originalStatus = nangoClient.getFacebookLiveVideoStatus;
  const { workerManager } = await import('../src/worker-manager.js');
  const originalStart = workerManager.startWorker;
  let snapshotBeforeWorker;
  let remoteState = null;
  let createCount = 0;
  let endCount = 0;

  nangoClient.isConfigured = () => true;
  let resolveCalled = false;
  let endCalled = false;
  let endErrorToThrow = null;

  nangoClient.resolveDestination = async (workspaceId, provider, externalId, broadcastId) => {
    if (provider === 'facebook') {
      resolveCalled = true;
      createCount++;
      assert.equal(workspaceId, wsId);
      assert.equal(externalId, 'page-123');
      return {
        streamUrl: 'rtmps://live-api-s.facebook.com:443/rtmp/',
        streamKey: 'fb-stream-key-abc?s_bl=1',
        liveVideoId: 'fb-live-video-123',
        connectionId: 'fb-nango-connection'
      };
    }
    return originalResolve.call(nangoClient, workspaceId, provider, externalId, broadcastId);
  };

  nangoClient.endFacebookLiveVideo = async (workspaceId, pageId, liveVideoId, nangoConnectionId) => {
    endCalled = true;
    endCount++;
    assert.equal(workspaceId, wsId);
    assert.equal(pageId, 'page-123');
    assert.equal(liveVideoId, 'fb-live-video-123');
    assert.equal(nangoConnectionId, 'fb-nango-connection');
    if (endErrorToThrow) {
      throw endErrorToThrow;
    }
    return { success: true };
  };
  nangoClient.getFacebookLiveVideoStatus = async () => {
    if (!remoteState) throw new Error('SECRET_PROVIDER_ERROR');
    return { id: 'fb-live-video-123', status: remoteState, permalink_url: null };
  };
  workerManager.startWorker = async function (...args) {
    snapshotBeforeWorker = JSON.parse(queryOne('SELECT broadcast_snapshot FROM stream_session_destinations WHERE stream_session_id = ? AND target_id = ?', [args[0], args[1]]).broadcast_snapshot);
    return originalStart.apply(this, args);
  };
  const webHeaders = { Cookie: `session_id=${userToken}; _csrf=${csrfSecret}`, 'x-csrf-token': csrfSecret };
  const disconnect = () => fetch(`${baseUrl}/api/workspaces/${wsId}/providers/facebook/disconnect`, { method: 'POST', headers: webHeaders });

  try {
    // 1. GET destinations endpoint includes Facebook
    const destRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/destinations`, {
      headers: { 'Cookie': `session_id=${userToken}` }
    });
    assert.equal(destRes.status, 200);
    const destData = await destRes.json();
    const fbDest = destData.destinations.find(d => d.id === targetId);
    assert.ok(fbDest);
    assert.equal(fbDest.provider, 'facebook');
    assert.equal(fbDest.ready, true);
    assert.equal(fbDest.status, 'ready');

    // 2. Preflight endpoint selects Facebook target via Device token
    const preflightRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/preflight`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ destinations: [targetId] })
    });
    assert.equal(preflightRes.status, 200);
    const preflightData = await preflightRes.json();
    assert.equal(preflightData.eligible, true);
    assert.equal(createCount, 0, 'status and preflight must not create a live video');

    // 3. Publish triggers session creation and activation
    const publishRes = await fetch(`${baseUrl}/api/streams/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: key, clientid: 'fb-client-id' })
    });
    assert.equal(publishRes.status, 200);

    // Get the newly created session from database
    const session = queryOne("SELECT * FROM stream_sessions WHERE device_id = ?", [deviceId]);
    assert.ok(session);
    const sessionId = session.id;
    assert.equal((await disconnect()).status, 409, 'reserved destination protects connection');

    // Verify session destination is reserved/pending
    const savedDest = queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ?', [sessionId]);
    assert.ok(savedDest);
    assert.equal(savedDest.target_id, targetId);

    // Wait for the worker to start and activation to complete
    const activatedDest = await waitForValue(() => {
      const d = queryOne("SELECT * FROM stream_session_destinations WHERE stream_session_id = ? AND broadcast_snapshot IS NOT NULL", [sessionId]);
      return d;
    });

    assert.ok(activatedDest);
    assert.equal(resolveCalled, true);

    // Verify broadcast_snapshot was persisted BEFORE worker start
    const snap = JSON.parse(activatedDest.broadcast_snapshot);
    assert.equal(snap.id, 'fb-live-video-123');
    assert.equal(snap.status, 'created');
    assert.equal(snap.pageId, 'page-123');
    assert.equal(snapshotBeforeWorker.id, 'fb-live-video-123');
    assert.equal(snapshotBeforeWorker.sessionId, sessionId);
    assert.equal(snapshotBeforeWorker.workspaceId, wsId);
    assert.ok(!JSON.stringify(snap).includes('fb-stream-key'));
    assert.equal((await publishIngestKey(key)).status, 200);
    assert.equal(createCount, 1, 'duplicate publish creates no second live object');
    assert.equal((await disconnect()).status, 409, 'streaming destination protects connection');
    const statusUrl = `${baseUrl}/api/workspaces/${wsId}/streams/${sessionId}/status`;
    let payload = await (await fetch(statusUrl, { headers: { Authorization: `Bearer ${deviceToken}` } })).json();
    assert.equal(payload.destinations[0].delivery.broadcastState, 'unknown');
    assert.equal(payload.destinations[0].delivery.receiving, 'unknown');
    remoteState = 'LIVE';
    payload = await (await fetch(`${baseUrl}/api/device/stream-status`, { headers: { Authorization: `Bearer ${deviceToken}` } })).json();
    assert.equal(payload.destinations[0].delivery.broadcastState, 'LIVE');
    assert.equal(payload.destinations[0].delivery.receiving, 'unknown');
    assert.equal(payload.destinations[0].broadcast_snapshot, undefined);
    assert.ok(!JSON.stringify(payload).includes('fb-stream-key'));
    const portal = await (await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/setup`, { headers: webHeaders })).json();
    assert.equal(portal.destinations.find(d => d.id === targetId).delivery.broadcastState, 'LIVE');

    // 4. Stop stream session fails when remote Facebook end fails (to make it retryable)
    endErrorToThrow = new Error('Meta API Rate Limit');
    const stopResFail = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/${sessionId}/stop`, {
      method: 'POST',
      headers: {
        'Cookie': `session_id=${userToken}; _csrf=${csrfSecret}`,
        'x-csrf-token': csrfSecret
      }
    });
    assert.equal(stopResFail.status, 400);
    const stopFailData = await stopResFail.json();
    assert.match(stopFailData.error, /Facebook live cleanup pending/);
    assert.ok(!JSON.stringify(stopFailData).includes('Meta API Rate Limit'));

    // Verify destination state is failed and stores error
    const failedDest = queryOne('SELECT * FROM stream_session_destinations WHERE id = ?', [activatedDest.id]);
    assert.equal(failedDest.status, 'failed');
    assert.match(failedDest.error_message, /Facebook live cleanup pending/);
    assert.equal((await disconnect()).status, 409, 'stopped session with pending cleanup protects connection');
    assert.equal((await publishIngestKey(key)).status, 409, 'pending cleanup prevents another live video');
    payload = await (await fetch(`${baseUrl}/api/device/stream-status`, { headers: { Authorization: `Bearer ${deviceToken}` } })).json();
    assert.equal(payload.destinations[0].cleanupPending, true);

    // 5. Retry stop session with successful Meta API call
    endErrorToThrow = null;
    db.run('DELETE FROM provider_targets WHERE id = ?', [targetId]);
    assert.equal((await disconnect()).status, 409, 'snapshot protects connection even when target was removed');
    const retryStop = () => fetch(`${baseUrl}/api/workspaces/${wsId}/streams/${sessionId}/stop`, {
      method: 'POST',
      headers: {
        'Cookie': `session_id=${userToken}; _csrf=${csrfSecret}`,
        'x-csrf-token': csrfSecret
      }
    });
    const [stopResSuccess, concurrentStop] = await Promise.all([retryStop(), retryStop()]);
    assert.equal(stopResSuccess.status, 200);
    assert.equal(concurrentStop.status, 400, 'second stop observes already stopped');
    assert.equal(endCount, 2, 'concurrent stops cause only one successful retry');

    // Verify destination status is stopped now
    const stoppedDest = queryOne('SELECT * FROM stream_session_destinations WHERE id = ?', [activatedDest.id]);
    assert.equal(stoppedDest.status, 'stopped');
    assert.equal(stoppedDest.error_message, null);
    assert.equal((await disconnect()).status, 200, 'confirmed end permits disconnect');

  } finally {
    // Restore original methods
    nangoClient.isConfigured = originalIsConfigured;
    nangoClient.resolveDestination = originalResolve;
    nangoClient.endFacebookLiveVideo = originalEnd;
    nangoClient.getFacebookLiveVideoStatus = originalStatus;
    workerManager.startWorker = originalStart;
  }
});

test('Facebook activation failure and concurrent stop retain exact cleanup binding before any worker', async () => {
  const { workerManager } = await import('../src/worker-manager.js');
  const originals = { configured: nangoClient.isConfigured, resolve: nangoClient.resolveDestination, end: nangoClient.endFacebookLiveVideo, start: workerManager.startWorker };
  const now = new Date().toISOString();
  let mode = 'worker-fail';
  let release;
  let entered;
  let endFail = false;
  let creates = 0;
  let starts = 0;
  const ends = [];
  nangoClient.isConfigured = () => true;
  nangoClient.resolveDestination = async (workspaceId, provider, externalId) => {
    assert.equal(provider, 'facebook');
    assert.equal(externalId, `page-${workspaceId}`);
    creates++;
    if (mode === 'race') {
      entered();
      await new Promise(resolve => { release = resolve; });
    }
    if (mode === 'parse-fail') {
      const error = new Error('Malformed stream URL; cleanup pending');
      Object.assign(error, { liveVideoId: `live-${workspaceId}`, pageId: externalId, connectionId: `connection-${workspaceId}` });
      throw error;
    }
    return { streamUrl: 'rtmps://live-api-s.facebook.com/rtmp/', streamKey: 'SECRET_RELAY_KEY', liveVideoId: `live-${workspaceId}`, connectionId: `connection-${workspaceId}` };
  };
  nangoClient.endFacebookLiveVideo = async (...args) => {
    ends.push(args);
    assert.deepEqual(args, [args[0], `page-${args[0]}`, `live-${args[0]}`, `connection-${args[0]}`]);
    if (endFail) throw new Error('SECRET_META_ERROR');
    return { success: true };
  };
  workerManager.startWorker = async function (...args) {
    starts++;
    const d = queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ?', [args[0]]);
    const snapshot = JSON.parse(d.broadcast_snapshot);
    assert.equal(snapshot.destinationId, d.id);
    assert.equal(snapshot.id, `live-${snapshot.workspaceId}`);
    assert.ok(!JSON.stringify(snapshot).includes('SECRET_'));
    if (mode === 'worker-fail') throw new Error('SECRET_ENCODER_ERROR');
    return originals.start.apply(this, args);
  };
  const fixture = async id => {
    const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, ?, 'active', ?, ?)", [id, id, future, now]);
    await addVerifiedWorkspaceOwner(id);
    const device = createActiveDeviceToken(id, id);
    const key = `key-${id}`;
    db.run('UPDATE devices SET ingest_key_hash = ? WHERE id = ?', [crypto.createHash('sha256').update(key).digest('hex'), device.deviceId]);
    db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'facebook', 'connected', ?)", [id, id, now]);
    db.run("INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at) VALUES (?, ?, ?, 'facebook', ?, ?, 1, ?)", [`target-${id}`, id, id, `page-${id}`, id, now]);
    const response = await publishIngestKey(key);
    assert.equal(response.status, 200);
    const { streamId } = await response.json();
    return { id, streamId, key, stop: () => fetch(`${baseUrl}/api/workspaces/${id}/streams/${streamId}/stop`, { method: 'POST', headers: { Authorization: `Bearer ${device.token}` } }) };
  };
  try {
    const failed = await fixture('fb-worker-start-failure');
    await waitForValue(() => queryOne("SELECT id FROM stream_sessions WHERE id = ? AND status = 'stopped'", [failed.streamId]));
    assert.equal(starts, 1);
    assert.equal(ends.length, 1);
    let destination = queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ?', [failed.streamId]);
    assert.equal(JSON.parse(destination.broadcast_snapshot).cleanupState, 'ended');
    assert.ok(!JSON.stringify(destination).includes('SECRET_'));

    mode = 'parse-fail';
    endFail = true;
    const malformed = await fixture('fb-malformed-pending');
    await waitForValue(() => queryOne("SELECT id FROM stream_sessions WHERE id = ? AND status = 'stopped'", [malformed.streamId]));
    destination = queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ?', [malformed.streamId]);
    assert.equal(destination.status, 'failed');
    assert.equal(JSON.parse(destination.broadcast_snapshot).id, 'live-fb-malformed-pending');
    assert.equal(JSON.parse(destination.broadcast_snapshot).cleanupState, 'pending');
    assert.equal(starts, 1, 'malformed URL never starts worker');
    endFail = false;
    assert.equal((await malformed.stop()).status, 200);

    mode = 'race';
    const resolving = new Promise(resolve => { entered = resolve; });
    const racing = await fixture('fb-activation-stop-race');
    await resolving;
    const stopPromise = racing.stop();
    // Duplicate publish while resolution is in flight must not create another remote object.
    assert.equal((await publishIngestKey(racing.key)).status, 200);
    release();
    assert.equal((await stopPromise).status, 200);
    assert.equal(creates, 3);
    assert.equal(ends.length, 4, 'one end per creation, plus one explicit failed-cleanup retry');
    destination = queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ?', [racing.streamId]);
    assert.equal(JSON.parse(destination.broadcast_snapshot).cleanupState, 'ended');
    assert.equal(queryOne("SELECT COUNT(*) AS count FROM stream_workers WHERE stream_session_id = ? AND status = 'running'", [racing.streamId]).count, 0);
    mode = 'shutdown';
    const shutdown = await fixture('fb-shutdown-before-timer');
    const { drainStreamOperations } = await import('../src/server.js');
    await drainStreamOperations();
    await workerManager.reconcileAfterRestart();
    assert.equal(queryOne('SELECT status FROM stream_sessions WHERE id = ?', [shutdown.streamId]).status, 'stopped');
    assert.equal(creates, 3, 'shutdown cancels unstarted activation timers');
  } finally {
    if (release) release();
    nangoClient.isConfigured = originals.configured;
    nangoClient.resolveDestination = originals.resolve;
    nangoClient.endFacebookLiveVideo = originals.end;
    workerManager.startWorker = originals.start;
  }
});

test('Facebook draft metadata: validation, tenant isolation, active-session guard and setup exposure', async (t) => {
  const wsId = 'ws_fb_meta_' + crypto.randomBytes(4).toString('hex');
  const otherWs = 'ws_fb_meta_other_' + crypto.randomBytes(4).toString('hex');
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  for (const id of [wsId, otherWs]) {
    db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, ?, 'active', ?, ?)", [id, id, future, now]);
    await addVerifiedWorkspaceOwner(id);
  }
  const registration = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `fbmeta_${crypto.randomBytes(4).toString('hex')}@example.test`, password: 'Password123!', workspaceName: 'meta owner' }) });
  const userId = (await registration.json()).user.id;
  const cookies = parseSetCookies(registration.headers);
  db.run("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [wsId, userId]);
  const webHeaders = { 'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`, 'X-CSRF-Token': cookies._csrf, 'Content-Type': 'application/json' };
  const otherCookiesRaw = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `fbmeta_other_${crypto.randomBytes(4).toString('hex')}@example.test`, password: 'Password123!', workspaceName: 'other' }) });
  const otherUserId = (await otherCookiesRaw.json()).user.id;
  const otherCookies = parseSetCookies(otherCookiesRaw.headers);
  db.run("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [otherWs, otherUserId]);
  const otherWebHeaders = { 'Cookie': `session_id=${otherCookies.session_id}; _csrf=${otherCookies._csrf}`, 'X-CSRF-Token': otherCookies._csrf, 'Content-Type': 'application/json' };

  // provider connections and targets
  const fbConn = 'pc_fb_meta_' + crypto.randomBytes(4).toString('hex');
  const ytConn = 'pc_yt_meta_' + crypto.randomBytes(4).toString('hex');
  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'facebook', 'connected', ?)", [fbConn, wsId, now]);
  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'youtube', 'connected', ?)", [ytConn, wsId, now]);
  const fbTarget = 'pt_fb_meta_' + crypto.randomBytes(4).toString('hex');
  const ytTarget = 'pt_yt_meta_' + crypto.randomBytes(4).toString('hex');
  db.run("INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at) VALUES (?, ?, ?, 'facebook', 'page-999', 'FB Page', 1, ?)", [fbTarget, wsId, fbConn, now]);
  db.run("INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at) VALUES (?, ?, ?, 'youtube', 'chan-999', 'YT Chan', 1, ?)", [ytTarget, wsId, ytConn, now]);
  // other workspace fb target for tenant mismatch test
  const otherFbTarget = 'pt_fb_meta_other_' + crypto.randomBytes(4).toString('hex');
  const otherConnId = 'pc_other_' + crypto.randomBytes(4).toString('hex');
  db.run("INSERT INTO provider_connections (id, workspace_id, provider, status, updated_at) VALUES (?, ?, 'facebook', 'connected', ?)", [otherConnId, otherWs, now]);
  db.run("INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at) VALUES (?, ?, ?, 'facebook', 'page-other', 'Other Page', 1, ?)", [otherFbTarget, otherWs, otherConnId, now]);

  // 400 for non-facebook
  const nonFbRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${ytTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: 'hello' }) });
  assert.equal(nonFbRes.status, 400);

  // 404 tenant mismatch (requesting other workspace target via wsId)
  const mismatchRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${otherFbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: 'hi' }) });
  assert.equal(mismatchRes.status, 404);

  // title over 255 rejected
  const tooLongTitle = 'a'.repeat(256);
  const longRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${fbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: tooLongTitle }) });
  assert.equal(longRes.status, 400);

  // non-string rejected
  const typeRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${fbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: 123 }) });
  assert.equal(typeRes.status, 400);
  const descTypeRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${fbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ description: 123 }) });
  assert.equal(descTypeRes.status, 400);

  // description over 5000 rejected
  const tooLongDesc = 'b'.repeat(5001);
  const longDescRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${fbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ description: tooLongDesc }) });
  assert.equal(longDescRes.status, 400);

  // successful write
  const okRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${fbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: 'My Title', description: 'My Description' }) });
  assert.equal(okRes.status, 200);
  const row = queryOne('SELECT draft_title, draft_description FROM provider_targets WHERE id = ?', [fbTarget]);
  assert.equal(row.draft_title, 'My Title');
  assert.equal(row.draft_description, 'My Description');

  // drafts visible in GET setup for facebook only
  const setupRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/setup`, { headers: { 'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}` } });
  assert.equal(setupRes.status, 200);
  const setupBody = await setupRes.json();
  const fbDest = setupBody.destinations.find(d => d.id === fbTarget);
  assert.ok(fbDest);
  assert.equal(fbDest.draftTitle, 'My Title');
  assert.equal(fbDest.draftDescription, 'My Description');
  const ytDest = setupBody.destinations.find(d => d.id === ytTarget);
  assert.ok(ytDest);
  assert.equal(ytDest.draftTitle, undefined);
  assert.equal(ytDest.draftDescription, undefined);

  // 409 during active session
  // Deselect youtube target to unblock facebook-only publish
  db.run('UPDATE provider_targets SET selected = 0 WHERE id = ?', [ytTarget]);
  const device = createActiveDeviceToken(wsId, 'fb_meta_active');
  const key = crypto.randomBytes(24).toString('base64url');
  db.run('UPDATE devices SET ingest_key_hash = ? WHERE id = ?', [crypto.createHash('sha256').update(key).digest('hex'), device.deviceId]);
  // Mock nango to avoid real calls during activation
  const origResolve = nangoClient.resolveDestination;
  const origConfigured = nangoClient.isConfigured;
  nangoClient.isConfigured = () => true;
  nangoClient.resolveDestination = async (workspaceId, provider) => {
    if (provider === 'facebook') return { streamUrl: 'rtmps://live-api-s.facebook.com:443/rtmp/', streamKey: 'key', liveVideoId: 'live-1', connectionId: 'conn-1' };
    throw new Error('unexpected');
  };
  const publishRes = await publishIngestKey(key);
  assert.equal(publishRes.status, 200);
  const session = await waitForValue(() => queryOne("SELECT id FROM stream_sessions WHERE device_id = ? AND status IN ('reserved','streaming')", [device.deviceId]));
  assert.ok(session);
  const conflictRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/providers/targets/${fbTarget}/metadata`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: 'new' }) });
  assert.equal(conflictRes.status, 409);
  // cleanup
  await fetch(`${baseUrl}/api/streams/publish_done`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: key }).toString() });
  await waitForValue(() => queryOne("SELECT id FROM stream_sessions WHERE id = ? AND status = 'stopped'", [session.id]));
  nangoClient.resolveDestination = origResolve;
  nangoClient.isConfigured = origConfigured;
});

test('Custom RTMP PUT: validation, re-encrypt only when provided, never returns key', async (t) => {
  const wsId = 'ws_crt_put_' + crypto.randomBytes(4).toString('hex');
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, ?, 'active', ?, ?)", [wsId, wsId, future, now]);
  await addVerifiedWorkspaceOwner(wsId);
  const reg = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `crtput_${crypto.randomBytes(4).toString('hex')}@example.test`, password: 'Password123!', workspaceName: 'crt owner' }) });
  const cookies = parseSetCookies(reg.headers);
  const userId = (await reg.json()).user.id;
  db.run("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [wsId, userId]);
  const webHeaders = { 'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}`, 'X-CSRF-Token': cookies._csrf, 'Content-Type': 'application/json' };

  const enc = cryptoUtils.encrypt('orig_secret', config.ENCRYPTION_SECRET);
  const crtId = 'crt_put_' + crypto.randomBytes(4).toString('hex');
  db.run("INSERT INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)", [crtId, wsId, 'Orig Name', 'rtmp://example.com/live', enc, now]);
  const originalRow = queryOne('SELECT encrypted_stream_key FROM custom_rtmp_targets WHERE id = ?', [crtId]);

  // successful name-only update should not change encrypted key
  const nameOnlyRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ name: 'New Name' }) });
  assert.equal(nameOnlyRes.status, 200);
  const afterNameOnly = queryOne('SELECT name, encrypted_stream_key, stream_url FROM custom_rtmp_targets WHERE id = ?', [crtId]);
  assert.equal(afterNameOnly.name, 'New Name');
  assert.equal(afterNameOnly.encrypted_stream_key, originalRow.encrypted_stream_key);
  const nameOnlyBody = await nameOnlyRes.json();
  assert.equal(nameOnlyBody.success, true);
  assert.equal(nameOnlyBody.encrypted_stream_key, undefined);
  assert.equal(nameOnlyBody.stream_key, undefined);

  // updating stream_key should re-encrypt
  const keyRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ stream_key: 'new_secret_123' }) });
  assert.equal(keyRes.status, 200);
  const afterKey = queryOne('SELECT encrypted_stream_key FROM custom_rtmp_targets WHERE id = ?', [crtId]);
  assert.notEqual(afterKey.encrypted_stream_key, originalRow.encrypted_stream_key);
  assert.equal(cryptoUtils.decrypt(afterKey.encrypted_stream_key, config.ENCRYPTION_SECRET), 'new_secret_123');
  const keyBody = await keyRes.json();
  assert.equal(keyBody.encrypted_stream_key, undefined);
  assert.equal(keyBody.stream_key, undefined);

  // validation: invalid URL protocol
  const badProto = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ stream_url: 'https://example.com/live' }) });
  assert.equal(badProto.status, 400);

  // validation: URL with credentials
  const badCred = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ stream_url: 'rtmp://user:pass@example.com/live' }) });
  assert.equal(badCred.status, 400);

  // validation: URL with query
  const badQuery = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ stream_url: 'rtmp://example.com/live?token=abc' }) });
  assert.equal(badQuery.status, 400);

  // validation: URL with fragment
  const badFrag = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ stream_url: 'rtmp://example.com/live#frag' }) });
  assert.equal(badFrag.status, 400);

  // successful stream_url update
  const urlOk = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ stream_url: 'rtmps://new.example/live' }) });
  assert.equal(urlOk.status, 200);
  assert.equal(queryOne('SELECT stream_url FROM custom_rtmp_targets WHERE id = ?', [crtId]).stream_url, 'rtmps://new.example/live');

  // GET should never return encrypted key
  const getRes = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets`, { headers: { 'Cookie': `session_id=${cookies.session_id}; _csrf=${cookies._csrf}` } });
  assert.equal(getRes.status, 200);
  const getBody = await getRes.json();
  const crt = getBody.targets.find(t => t.id === crtId);
  assert.ok(crt);
  assert.equal(crt.encrypted_stream_key, undefined);
  assert.equal(crt.stream_key, undefined);
  assert.ok(!JSON.stringify(getBody).includes('new_secret_123'));

  // 409 when in active session
  const device = createActiveDeviceToken(wsId, 'crt_put_active');
  const ingestKey = crypto.randomBytes(24).toString('base64url');
  db.run('UPDATE devices SET ingest_key_hash = ? WHERE id = ?', [crypto.createHash('sha256').update(ingestKey).digest('hex'), device.deviceId]);
  const pub = await publishIngestKey(ingestKey);
  assert.equal(pub.status, 200);
  const sess = await waitForValue(() => queryOne("SELECT id FROM stream_sessions WHERE device_id = ? AND status IN ('reserved','streaming')", [device.deviceId]));
  assert.ok(sess);
  const conflict = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ name: 'conflict' }) });
  assert.equal(conflict.status, 409);
  await fetch(`${baseUrl}/api/streams/publish_done`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: ingestKey }).toString() });
  await waitForValue(() => queryOne("SELECT id FROM stream_sessions WHERE id = ? AND status = 'stopped'", [sess.id]));

  // 404 tenant mismatch
  const otherWs = 'ws_crt_put_other_' + crypto.randomBytes(4).toString('hex');
  db.run("INSERT INTO workspaces (id, name, paystack_status, paid_until, created_at) VALUES (?, ?, 'active', ?, ?)", [otherWs, otherWs, future, now]);
  await addVerifiedWorkspaceOwner(otherWs);
  const otherReg = await registerVerified(baseUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `crtother_${crypto.randomBytes(4).toString('hex')}@example.test`, password: 'Password123!', workspaceName: 'other' }) });
  const otherCookies = parseSetCookies(otherReg.headers);
  const otherUserId = (await otherReg.json()).user.id;
  db.run("INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, 'owner')", [otherWs, otherUserId]);
  const otherHeaders = { 'Cookie': `session_id=${otherCookies.session_id}; _csrf=${otherCookies._csrf}`, 'X-CSRF-Token': otherCookies._csrf, 'Content-Type': 'application/json' };
  const crossRes = await fetch(`${baseUrl}/api/workspaces/${otherWs}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: otherHeaders, body: JSON.stringify({ name: 'hax' }) });
  assert.equal(crossRes.status, 404);

  // 402 entitlement check
  db.run("UPDATE workspaces SET paystack_status = 'none', paid_until = NULL WHERE id = ?", [wsId]);
  const paywall = await fetch(`${baseUrl}/api/workspaces/${wsId}/streams/custom-targets/${crtId}`, { method: 'PUT', headers: webHeaders, body: JSON.stringify({ name: 'should402' }) });
  assert.equal(paywall.status, 402);
});
