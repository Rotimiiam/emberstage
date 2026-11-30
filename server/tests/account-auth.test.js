import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = ':memory:';
process.env.ENCRYPTION_SECRET = 'isolated-account-auth-test';
process.env.APP_BASE_URL = 'https://account.example.com';
process.env.SES_FROM_EMAIL = 'sender@example.com';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
for (const provider of ['GOOGLE', 'FACEBOOK', 'TWITCH']) {
  process.env[`AUTH_${provider}_CLIENT_ID`] = `${provider.toLowerCase()}-account-client`;
  process.env[`AUTH_${provider}_CLIENT_SECRET`] = 'synthetic-account-secret';
}
const { handleRequest } = await import('../src/server.js');
const { db, initDatabase } = await import('../src/db.js');
const { accountAuthClient, validateGoogleIdentity, accountAuthJson } = await import('../src/account-auth.js');
const { mailer } = await import('../src/ses-mailer.js');
const { hashPassword } = await import('../src/crypto-utils.js');
initDatabase();
const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const now = () => Math.floor(Date.now() / 1000);
let base, server, messages, identity, claimsOverride, exchanges;
const realFacebook = accountAuthClient.facebook, realTwitch = accountAuthClient.twitch;
const nativeFetch = globalThis.fetch;
// Prevent accidental provider/cloud requests even if a test forgets its mock.
globalThis.fetch = (url, options) => {
  assert.match(String(url), /^http:\/\/127\.0\.0\.1:\d+\//, 'unmocked external HTTP prohibited');
  return nativeFetch(url, options);
};
function jwt(claims, header = {}) {
  const parts = [Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-key', ...header })).toString('base64url'),
    Buffer.from(JSON.stringify(claims)).toString('base64url')];
  return `${parts.join('.')}.${crypto.sign('RSA-SHA256', Buffer.from(parts.join('.')), pair.privateKey).toString('base64url')}`;
}
function googleClaims(nonce) {
  return { iss: 'https://accounts.google.com', aud: 'google-account-client', iat: now(), exp: now() + 3600,
    nonce, sub: identity.subject, email: identity.email, email_verified: true, ...claimsOverride };
}
test.before(async () => {
  server = http.createServer(handleRequest);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { globalThis.fetch = nativeFetch; await new Promise(resolve => server.close(resolve)); });
test.beforeEach(() => {
  db.exec('DELETE FROM users; DELETE FROM workspaces; DELETE FROM account_auth_states;');
  process.env.NODE_ENV = 'test';
  process.env.APP_BASE_URL = 'https://account.example.com';
  process.env.SES_FROM_EMAIL = 'sender@example.com';
  messages = []; exchanges = 0; claimsOverride = {};
  identity = { subject: 'immutable-123', email: 'synthetic@gmail.com', emailVerified: false };
  mailer.send = async message => { messages.push(message); };
  accountAuthClient.google.exchangeCode = async (code, verifier, cfg, signal) => {
    exchanges++;
    assert.equal(code, 'synthetic-code'); assert.match(verifier, /^[a-f0-9]{64}$/);
    assert.equal(cfg.clientId, 'google-account-client'); assert.ok(signal instanceof AbortSignal);
    const row = db.queryOne('SELECT * FROM account_auth_states');
    assert.equal(row, undefined, 'state consumed before awaiting exchange');
    return { id_token: jwt(googleClaims(currentNonce)), access_token: 'must-not-persist', refresh_token: 'must-not-persist' };
  };
  accountAuthClient.google.fetchJwks = async () => ({ keys: [jwk] });
  for (const provider of ['facebook', 'twitch']) accountAuthClient[provider] = async () => { exchanges++; return { ...identity, emailVerified: false }; };
});
let currentNonce;
function cookiesOf(res) { return res.headers.getSetCookie().map(value => value.split(';')[0]).join('; '); }
async function request(path, options = {}) { return fetch(base + path, { redirect: 'manual', ...options }); }
async function start(provider = 'google', intent = 'signup') {
  const response = await request(`/api/auth/${provider}/start?intent=${intent}`);
  assert.equal(response.status, 302);
  const url = new URL(response.headers.get('location'));
  currentNonce = url.searchParams.get('nonce');
  return { response, url, state: url.searchParams.get('state'), cookies: cookiesOf(response), provider };
}
function callback(flow, query = '') {
  return request(`/api/auth/${flow.provider}/callback?state=${flow.state}&code=synthetic-code${query}`, { headers: { Cookie: flow.cookies } });
}
async function me(cookies) { return (await request('/api/auth/me', { headers: { Cookie: cookies } })).json(); }
function post(path, body, cookies, csrf = true) {
  const headers = { 'Content-Type': 'application/json', ...(cookies ? { Cookie: cookies } : {}) };
  if (csrf && cookies) headers['X-CSRF-Token'] = /(?:^|; )_csrf=([^;]+)/.exec(cookies)?.[1] || '';
  return request(path, { method: 'POST', headers, body: JSON.stringify(body) });
}
function legacy(email = 'Existing@Example.com', verified = null, required = 0) {
  db.run('INSERT INTO users(id,email,password_hash,has_password,email_verification_required,email_verified_at,created_at) VALUES (?,?,?,1,?,?,?)',
    ['legacy', email, hashPassword('Password123!'), required, verified, new Date().toISOString()]);
}

test('public configuration is credential-separated and callbacks/scopes are exact', async () => {
  const config = await (await request('/api/auth/config')).json();
  for (const provider of ['google', 'facebook', 'twitch']) {
    assert.deepEqual(config[provider], { enabled: true, startUrl: `/api/auth/${provider}/start`, signupUrl: `/api/auth/${provider}/start?intent=signup` });
    const flow = await start(provider);
    assert.equal(flow.response.headers.get('cache-control'), 'no-store');
    assert.equal(flow.response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(flow.url.searchParams.get('redirect_uri'), `https://account.example.com/api/auth/${provider}/callback`);
    assert.equal(flow.url.searchParams.get('scope'), { google: 'openid email profile', facebook: 'public_profile,email', twitch: 'user:read:email' }[provider]);
    assert.match(flow.cookies, new RegExp(`account_auth_${provider}=[a-f0-9]{64}`));
    assert.match(flow.response.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax; Max-Age=600/);
    assert.ok(!flow.url.href.includes('synthetic-account-secret'));
    const row = db.queryOne('SELECT * FROM account_auth_states WHERE provider = ?', [provider]);
    assert.notEqual(row.state_hash, flow.state);
    assert.equal(row.expires_at > Date.now(), true);
    if (provider === 'google' || provider === 'twitch') assert.equal(flow.url.searchParams.get('code_challenge'), crypto.createHash('sha256').update(row.verifier).digest('base64url'));
    else assert.equal(flow.url.searchParams.has('code_challenge'), false);
  }
  assert.ok(!JSON.stringify(config).includes('synthetic-account-secret'));
  delete process.env.AUTH_TWITCH_CLIENT_ID;
  process.env.TWITCH_CLIENT_ID = 'broadcast-only'; process.env.NANGO_SECRET_KEY = 'broadcast-only';
  assert.equal((await (await request('/api/auth/config')).json()).twitch.enabled, false);
  assert.equal((await request('/api/auth/twitch/start')).status, 503);
  process.env.AUTH_TWITCH_CLIENT_ID = 'twitch-account-client';
});

test('Google signup validates signed identity, creates owner workspace, and stores no tokens', async () => {
  const result = await callback(await start());
  assert.equal(result.headers.get('location'), '/app');
  const cookies = cookiesOf(result);
  const user = (await me(cookies)).user;
  assert.equal(user.emailVerified, true); assert.equal(user.emailVerificationRequired, false);
  assert.equal(db.queryOne('SELECT has_password FROM users').has_password, 0);
  assert.equal(db.queryOne('SELECT password_hash FROM users').password_hash, '');
  assert.equal(db.queryOne('SELECT role FROM memberships').role, 'owner');
  assert.equal(db.queryOne('SELECT provider FROM account_identities').provider, 'google');
  assert.equal(db.queryOne('SELECT issuer FROM account_identities').issuer, 'https://accounts.google.com');
  assert.equal(messages.length, 0);
  assert.equal((await request('/api/workspaces', { headers: { Cookie: cookies } })).status, 200);
  assert.equal((await post('/api/auth/login', { email: identity.email, password: 'anything-long' })).status, 401);
  const dump = JSON.stringify(['users', 'account_identities', 'web_sessions', 'audit_records', 'account_auth_states'].map(table => db.queryAll(`SELECT * FROM ${table}`)));
  assert.ok(!dump.includes('must-not-persist'));
  assert.ok(!result.headers.get('location').includes('token'));
});

for (const provider of ['facebook', 'twitch', 'google']) {
  test(`${provider} unverified email uses SES, exact pending gates, CSRF, confirmation and provider re-login`, async () => {
    identity.email = 'pending@example.com';
    const result = await callback(await start(provider));
    assert.equal(result.headers.get('location'), '/app');
    const cookies = cookiesOf(result);
    const user = (await me(cookies)).user;
    assert.equal(user.emailVerified, false); assert.equal(user.emailVerificationRequired, true);
    const token = new URL(messages[0].link).hash.slice('#verify-email='.length);
    for (const path of ['/api/workspaces', `/api/workspaces/${db.queryOne('SELECT id FROM workspaces').id}/devices`]) {
      const denied = await request(path, { headers: { Cookie: cookies } });
      assert.equal(denied.status, 403); assert.equal((await denied.json()).error, 'EMAIL_VERIFICATION_REQUIRED');
    }
    assert.equal((await post('/api/auth/verify-email', { token }, cookies, false)).status, 403);
    assert.equal((await post('/api/auth/verify-email', { token }, cookies)).status, 200);
    assert.equal((await request('/api/auth/me', { headers: { Cookie: cookies } })).status, 401);
    const again = await callback(await start(provider, 'signin'));
    assert.equal((await me(cookiesOf(again))).user.id, user.id);
    assert.equal((await me(cookiesOf(again))).user.emailVerified, true);
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 1);
    assert.equal(messages.length, 1);
  });
}

test('missing SES config fails signup atomically; send failure retains recoverable pending account', async () => {
  process.env.SES_FROM_EMAIL = '';
  let result = await callback(await start('twitch'));
  assert.equal(result.headers.get('location'), '/app?error=VERIFICATION_EMAIL_UNAVAILABLE');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 0);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM account_identities').n, 0);
  process.env.SES_FROM_EMAIL = 'sender@example.com';
  mailer.send = async () => { throw new Error('sensitive-provider-diagnostic'); };
  result = await callback(await start('twitch'));
  assert.equal(result.headers.get('location'), '/app?error=VERIFICATION_EMAIL_SEND_FAILED');
  assert.equal((await me(cookiesOf(result))).user.emailVerificationRequired, true);
});

for (const provider of ['google', 'facebook', 'twitch']) {
  test(`${provider} never merges case-insensitive existing email; missing identity needs sign up`, async () => {
    legacy(); identity.email = 'existing@example.com';
    let result = await callback(await start(provider));
    assert.equal(result.headers.get('location'), '/app?error=AUTH_EXISTING_SIGNIN_REQUIRED');
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 1);
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM account_identities').n, 0);
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM web_sessions').n, 0);
    identity.email = 'new@gmail.com';
    result = await callback(await start(provider, 'signin'));
    assert.equal(result.headers.get('location'), '/app?error=AUTH_SIGNUP_REQUIRED');
    assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 1);
  });
}

test('immutable subject survives changed email and legacy Google verification is never rewritten', async () => {
  legacy();
  db.run('INSERT INTO google_identities(google_sub,user_id,email,created_at) VALUES (?,?,?,?)', [identity.subject, 'legacy', 'Existing@Example.com', new Date().toISOString()]);
  identity.email = 'changed@gmail.com';
  const result = await callback(await start('google', 'signin'));
  const user = (await me(cookiesOf(result))).user;
  assert.equal(user.id, 'legacy'); assert.equal(user.email, 'Existing@Example.com');
  assert.equal(user.emailVerified, false); assert.equal(user.emailVerificationRequired, false);
  assert.equal(db.queryOne('SELECT email_verified_at FROM users').email_verified_at, null);
  assert.equal((await post('/api/auth/login', { email: 'existing@example.com', password: 'Password123!' })).status, 200);
});

test('legacy pending Google account remains gated despite a newly verified provider email', async () => {
  legacy('pending@example.com', null, 1);
  db.run('INSERT INTO google_identities(google_sub,user_id,email,created_at) VALUES (?,?,?,?)', [identity.subject, 'legacy', identity.email, new Date().toISOString()]);
  const result = await callback(await start('google', 'signin'));
  assert.equal((await me(cookiesOf(result))).user.emailVerificationRequired, true);
  assert.equal(db.queryOne('SELECT email_verified_at FROM users').email_verified_at, null);
});

test('same subject in a different provider does not select an existing account', async () => {
  await callback(await start('google'));
  identity.email = 'second@example.com';
  await callback(await start('twitch'));
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 2);
  assert.equal(db.queryOne('SELECT COUNT(DISTINCT user_id) AS n FROM account_identities').n, 2);
});

test('missing email denies new accounts without invented addresses or verification', async () => {
  identity.email = null;
  const result = await callback(await start('facebook'));
  assert.equal(result.headers.get('location'), '/app?error=AUTH_EMAIL_REQUIRED');
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 0);
});

test('browser/provider-bound state rejects stolen, expired, duplicated and replayed callbacks', async () => {
  const flow = await start('twitch');
  let result = await request(`/api/auth/twitch/callback?state=${flow.state}&code=synthetic-code`);
  assert.equal(result.headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  result = await request(`/api/auth/facebook/callback?state=${flow.state}&code=synthetic-code`, { headers: { Cookie: flow.cookies } });
  assert.equal(result.headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  assert.equal(exchanges, 0);
  result = await callback(flow, `&state=${flow.state}`);
  assert.equal(result.headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  db.run('UPDATE account_auth_states SET expires_at = ?', [Date.now() - 1]);
  result = await callback(flow);
  assert.equal(result.headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  assert.equal(exchanges, 0);
  const valid = await start('twitch');
  result = await callback(valid);
  assert.equal(result.headers.get('location'), '/app');
  result = await callback(valid);
  assert.equal(result.headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  assert.equal(exchanges, 1);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 1);
});

test('denial consumes callback once, config drift fails closed, safe redirects ignore returnTo', async () => {
  let flow = await start('google');
  let result = await callback(flow, '&error=access_denied&error_description=PRIVATE');
  assert.equal(result.headers.get('location'), '/app?error=AUTH_PROVIDER_DENIED');
  assert.equal(exchanges, 0); assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM account_auth_states').n, 0);
  flow = await start('google'); process.env.APP_BASE_URL = 'https://different.example.com';
  result = await callback(flow);
  assert.equal(result.headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  process.env.APP_BASE_URL = 'https://account.example.com';
  flow = await start('google');
  result = await callback(flow, '&returnTo=https%3A%2F%2Fevil.example');
  assert.equal(result.headers.get('location'), '/app');
});

test('simultaneous callbacks exchange a code once and create one session only', async () => {
  const flow = await start('twitch');
  const results = await Promise.all([callback(flow), callback(flow)]);
  assert.deepEqual(results.map(result => result.headers.get('location')).sort(), ['/app', '/app?error=AUTH_CALLBACK_INVALID']);
  assert.equal(exchanges, 1);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM users').n, 1);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM web_sessions').n, 1);
});

test('known Twitch subject signs in without provider email access, preserving stored email and pending gate', async () => {
  const result = await callback(await start('twitch'));
  const original = (await me(cookiesOf(result))).user;
  identity.email = null;
  const again = await callback(await start('twitch', 'signin'));
  assert.equal(again.headers.get('location'), '/app');
  assert.deepEqual((await me(cookiesOf(again))).user, original);
  assert.equal(messages.length, 1);
});

test('existing-session/device starts and cross-site starts fail closed; production cookies secure', async () => {
  for (const headers of [{ Cookie: 'session_id=existing' }, { Authorization: 'Bearer device-token' }]) {
    assert.equal((await request('/api/auth/google/start', { headers })).status, 409);
  }
  assert.equal((await request('/api/auth/google/start', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  process.env.NODE_ENV = 'production';
  const flow = await start('google');
  assert.match(flow.response.headers.getSetCookie()[0], /; Secure$/);
  const result = await callback(flow);
  assert.ok(result.headers.getSetCookie().every(value => value.endsWith('; Secure')));
  process.env.APP_BASE_URL = 'http://not-loopback.example';
  assert.equal((await request('/api/auth/google/start')).status, 503);
});

test('provider exchange exceptions are sanitized and failed callbacks cannot replay', async () => {
  accountAuthClient.twitch = async () => { exchanges++; throw new Error('secret-token-sensitive-response'); };
  const flow = await start('twitch');
  const result = await callback(flow);
  assert.equal(result.headers.get('location'), '/app?error=AUTH_PROVIDER_FAILED');
  assert.equal((await callback(flow)).headers.get('location'), '/app?error=AUTH_CALLBACK_INVALID');
  assert.equal(exchanges, 1); assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM web_sessions').n, 0);
});

const goodClaims = { iss: 'https://accounts.google.com', aud: 'google-account-client', sub: 'immutable',
  email: 'synthetic@gmail.com', email_verified: true, nonce: 'nonce', iat: now(), exp: now() + 3600 };
for (const [name, change] of Object.entries({
  issuer: { iss: 'https://evil.example' }, audience: { aud: 'other-client' }, nonce: { nonce: 'wrong' },
  expiryMissing: { exp: undefined }, expiryString: { exp: String(now() + 3600) }, expired: { exp: now() - 1 },
  issuedAtMissing: { iat: undefined }, futureIssued: { iat: now() + 600 }, notBefore: { nbf: now() + 600 },
  emailFalse: { email_verified: false }, emailString: { email_verified: 'true' }, subjectMissing: { sub: '' },
  party: { azp: 'wrong' }, multipleAudience: { aud: ['google-account-client', 'other'] }
})) test(`Google OIDC rejects ${name}`, () => {
  assert.throws(() => validateGoogleIdentity(jwt({ ...goodClaims, ...change }), { keys: [jwk] }, { clientId: 'google-account-client' }, 'nonce'));
});

test('Google validates signature/key/algorithm and authorized party; third-party email requires SES', () => {
  const valid = jwt(goodClaims);
  assert.throws(() => validateGoogleIdentity(valid.slice(0, -8) + 'AAAAAAAA', { keys: [jwk] }, { clientId: 'google-account-client' }, 'nonce'));
  assert.throws(() => validateGoogleIdentity(jwt(goodClaims, { alg: 'none' }), { keys: [jwk] }, { clientId: 'google-account-client' }, 'nonce'));
  assert.throws(() => validateGoogleIdentity(valid, { keys: [jwk, jwk] }, { clientId: 'google-account-client' }, 'nonce'));
  assert.throws(() => validateGoogleIdentity(valid, { keys: [] }, { clientId: 'google-account-client' }, 'nonce'));
  const parse = claims => validateGoogleIdentity(jwt({ ...goodClaims, ...claims }), { keys: [jwk] }, { clientId: 'google-account-client' }, 'nonce');
  assert.equal(parse({ email: 'other@example.com' }).emailVerified, false);
  assert.equal(parse({ email: 'worker@example.com', hd: 'example.com' }).emailVerified, true);
  assert.equal(parse({ aud: ['google-account-client', 'other'], azp: 'google-account-client' }).subject, 'immutable');
});

test('bounded HTTP transport rejects redirects, oversized/non-JSON/failure and suppresses diagnostics', async () => {
  const previous = globalThis.fetch;
  try {
    let opts;
    globalThis.fetch = async (url, options) => { opts = options; return new Response(JSON.stringify({ ok: true })); };
    assert.deepEqual(await accountAuthJson('https://fixed.example'), { ok: true });
    assert.equal(opts.redirect, 'error'); assert.ok(opts.signal instanceof AbortSignal);
    for (const response of [new Response('PRIVATE', { status: 401 }), new Response('not-json'), new Response('x'.repeat(65_537))]) {
      globalThis.fetch = async () => response;
      await assert.rejects(accountAuthJson('https://fixed.example'), { message: 'AUTH_PROVIDER_FAILED' });
    }
    globalThis.fetch = async () => { throw new Error('private-url-token-secret'); };
    await assert.rejects(accountAuthJson('https://fixed.example'), { message: 'AUTH_PROVIDER_FAILED' });
  } finally { globalThis.fetch = previous; }
});

test('HTTP deadline aborts a stalled response body using the same exchange signal', async () => {
  const slow = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{'); // No remaining bytes: exercise body-read timeout, not just headers.
  });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  try {
    const signal = AbortSignal.timeout(30);
    await assert.rejects(accountAuthJson(`http://127.0.0.1:${slow.address().port}/stalled`, {}, signal), { message: 'AUTH_PROVIDER_FAILED' });
    assert.equal(signal.aborted, true);
  } finally { slow.closeAllConnections(); await new Promise(resolve => slow.close(resolve)); }
});

test('real Twitch client validates app/subject/scopes before returning unverified email, no broadcast credentials', async () => {
  const previous = globalThis.fetch;
  const cfg = { clientId: 'twitch-account-client', clientSecret: 'synthetic-account-secret', redirectUri: 'https://account.example.com/api/auth/twitch/callback' };
  const valid = { client_id: cfg.clientId, user_id: 'twitch-123', expires_in: 600, scopes: ['user:read:email'] };
  let validation = valid, userId = 'twitch-123', calls;
  try {
    globalThis.fetch = async (url, options) => {
      calls.push({ url, options });
      if (url === 'https://id.twitch.tv/oauth2/token') return Response.json({ access_token: 'synthetic-token' });
      if (url === 'https://id.twitch.tv/oauth2/validate') return Response.json(validation);
      assert.equal(url, 'https://api.twitch.tv/helix/users');
      assert.equal(options.headers['Client-Id'], cfg.clientId);
      return Response.json({ data: [{ id: userId, email: 'twitch@example.com' }] });
    };
    calls = [];
    assert.deepEqual(await realTwitch('code', 'verifier', cfg, AbortSignal.timeout(15000)), { subject: 'twitch-123', email: 'twitch@example.com', emailVerified: false });
    assert.equal(calls[0].options.body.get('client_secret'), cfg.clientSecret);
    assert.equal(calls[0].options.body.get('code_verifier'), 'verifier');
    for (const change of [{ client_id: 'broadcast-client' }, { user_id: '' }, { expires_in: 0 }, { scopes: [] }]) {
      validation = { ...valid, ...change }; calls = [];
      await assert.rejects(realTwitch('code', 'verifier', cfg, AbortSignal.timeout(15000)));
      assert.equal(calls.length, 2);
    }
    validation = valid; userId = 'different-subject'; calls = [];
    await assert.rejects(realTwitch('code', 'verifier', cfg, AbortSignal.timeout(15000)));
  } finally { globalThis.fetch = previous; }
});

test('real Facebook client proves app/subject/token validity and never asserts email verified', async () => {
  const previous = globalThis.fetch;
  const cfg = { clientId: 'facebook-account-client', clientSecret: 'synthetic-account-secret', redirectUri: 'https://account.example.com/api/auth/facebook/callback' };
  const valid = { app_id: cfg.clientId, user_id: 'facebook-123', type: 'USER', is_valid: true, expires_at: now() + 600, data_access_expires_at: now() + 600 };
  let data = valid, userId = 'facebook-123';
  try {
    globalThis.fetch = async (url, options) => {
      assert.ok(!String(url).includes(cfg.clientSecret));
      if (String(url).endsWith('/oauth/access_token')) return Response.json({ access_token: 'synthetic-token' });
      if (String(url).includes('/debug_token?')) {
        assert.equal(options.headers.Authorization, `Bearer ${cfg.clientId}|${cfg.clientSecret}`);
        return Response.json({ data });
      }
      assert.match(String(url), /\/me\?/); assert.equal(options.headers.Authorization, 'Bearer synthetic-token');
      return Response.json({ id: userId, email: 'facebook@example.com' });
    };
    assert.deepEqual(await realFacebook('code', 'verifier', cfg, AbortSignal.timeout(15000)), { subject: 'facebook-123', email: 'facebook@example.com', emailVerified: false });
    for (const change of [{ app_id: 'broadcast-client' }, { is_valid: false }, { type: 'PAGE' }, { expires_at: 0 }, { data_access_expires_at: 0 }]) {
      data = { ...valid, ...change };
      await assert.rejects(realFacebook('code', 'verifier', cfg, AbortSignal.timeout(15000)));
    }
    data = valid; userId = 'different-subject';
    await assert.rejects(realFacebook('code', 'verifier', cfg, AbortSignal.timeout(15000)));
  } finally { globalThis.fetch = previous; }
});
