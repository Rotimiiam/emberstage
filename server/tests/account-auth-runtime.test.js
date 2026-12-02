import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from 'better-auth/crypto';
import { createAuthSchema } from '../src/auth-schema.js';
import { createAccountAuthOptions, createAccountAuthRuntime, verifyAccountPassword,
  googleProfilePolicy, twitchUserInfo, facebookUserInfo, stripOAuthTokens, installAccountAuth } from '../src/account-auth.js';
import { authTransactionOpen, assertAppWriteAllowed, runWithAppWriteContext,
  appWriteWasBlocked } from '../src/auth-write-fence.js';

const origin = 'https://runtime.invalid';
const settings = { APP_BASE_URL: origin, AUTH_SECRET: 'synthetic-auth-only-secret-000000000000000000',
  ENCRYPTION_SECRET: 'different-synthetic-encryption-secret', IS_PROD: false };
const denyFetch = async () => { throw new Error('UNEXPECTED_EXTERNAL_REQUEST'); };
globalThis.fetch = denyFetch;
process.env.AWS_EC2_METADATA_DISABLED = 'true';

function fixture(filename = ':memory:') {
  const database = new DatabaseSync(filename);
  if (filename !== ':memory:') database.exec('PRAGMA journal_mode=WAL');
  database.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,
      has_password INTEGER DEFAULT 1,email_verification_required INTEGER NOT NULL DEFAULT 0,
      email_verified_at TEXT,created_at TEXT NOT NULL);
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE memberships(workspace_id TEXT REFERENCES workspaces(id),user_id TEXT REFERENCES users(id),
      role TEXT,PRIMARY KEY(workspace_id,user_id));
    CREATE TABLE audit_records(id TEXT PRIMARY KEY,workspace_id TEXT REFERENCES workspaces(id),
      user_id TEXT REFERENCES users(id),action TEXT,details TEXT,created_at TEXT);
    CREATE TABLE email_verifications(user_id TEXT PRIMARY KEY REFERENCES users(id),token_hash TEXT,
      expires_at TEXT,sent_at TEXT);
    CREATE TABLE email_send_attempts(user_id TEXT REFERENCES users(id),attempted_at INTEGER);`);
  createAuthSchema(database);
  database.prepare('INSERT INTO auth_migration VALUES (1,1,?,?,?,?)').run(
    '1.7.29', new Date().toISOString(), 'synthetic-only', 'web-reauth');
  return database;
}
async function seed(database, { pending = false, legacy = false } = {}) {
  const now = new Date().toISOString();
  const password = 'synthetic-password-123';
  const salt = '0123456789abcdef0123456789abcdef';
  const hash = legacy ? `emberstage-v1:${salt}:${crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex')}` : await hashPassword(password);
  database.prepare(`INSERT INTO users(id,email,password_hash,has_password,email_verification_required,
    created_at,auth_name,auth_email,auth_email_verified,auth_updated_at) VALUES (?,?,?,1,?,?,?,?,0,?)`).run(
    'u_synthetic', 'MixedCase@example.invalid', '', pending ? 1 : 0, now, 'Synthetic', 'mixedcase@example.invalid', now);
  database.prepare(`INSERT INTO auth_accounts(id,account_id,provider_id,user_id,issuer,password,created_at,updated_at)
    VALUES ('a_synthetic','u_synthetic','credential','u_synthetic','emberstage',?,?,?)`).run(hash, now, now);
  database.prepare("INSERT INTO workspaces (id,name,created_at) VALUES ('w_synthetic','Synthetic',?)").run(now);
  database.exec("INSERT INTO memberships (workspace_id,user_id,role) VALUES ('w_synthetic','u_synthetic','owner')");
  return password;
}
const req = (cookie = '', url = '/') => ({ method: 'GET', url, headers: { origin, cookie } });
const cookiesOf = response => response.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
async function login(runtime, password) {
  return runtime.call(req(), '/sign-in/email', { email: 'mixedcase@example.invalid', password });
}

test('separate explicit signing secret and strict origin are mandatory', () => {
  for (const bad of [{ AUTH_SECRET: null }, { AUTH_SECRET: settings.ENCRYPTION_SECRET },
    { APP_BASE_URL: 'https://runtime.invalid/untrusted' }, { APP_BASE_URL: 'http://runtime.invalid' }]) {
    assert.throws(() => createAccountAuthOptions({ database: {}, settings: { ...settings, ...bad } }), /AUTH_CONFIGURATION_REQUIRED/);
  }
  const options = createAccountAuthOptions({ database: {}, settings });
  assert.equal(options.telemetry.enabled, false);
  assert.equal(options.session.expiresIn, 86400);
  assert.equal(options.session.cookieCache.enabled, false);
  assert.equal(options.session.disableSessionRefresh, true);
  assert.equal(options.secondaryStorage, undefined);
  assert.deepEqual(options.account.accountLinking, { enabled: true, disableImplicitLinking: true,
    allowUnlinkingAll: false, trustedProviders: ['google', 'facebook', 'twitch'],
    allowDifferentEmails: true, updateUserInfoOnLink: false });
});

test('framework maintained passwords and explicitly tagged legacy verifier only', async () => {
  const hash = await hashPassword('synthetic-password-123');
  assert.equal(await verifyAccountPassword({ hash, password: 'synthetic-password-123' }), true);
  assert.equal(await verifyAccountPassword({ hash, password: 'wrong' }), false);
  const salt = '0123456789abcdef0123456789abcdef';
  const old = `${salt}:${crypto.scryptSync('synthetic-password-123', salt, 64).toString('hex')}`;
  assert.equal(await verifyAccountPassword({ hash: old, password: 'synthetic-password-123' }), false);
  assert.equal(await verifyAccountPassword({ hash: 'emberstage-v1:' + old, password: 'synthetic-password-123' }), true);
  assert.equal(await verifyAccountPassword({ hash: 'emberstage-v1:' + old + ':extra', password: 'synthetic-password-123' }), false);
  const uppercaseSalt = salt.toUpperCase();
  const uppercaseHash = crypto.scryptSync('synthetic-password-123', uppercaseSalt, 64).toString('hex').toUpperCase();
  assert.equal(await verifyAccountPassword({ hash: `emberstage-v1:${uppercaseSalt}:${uppercaseHash}`, password: 'synthetic-password-123' }), true);
});

test('signed revocable 24h database sessions preserve IDs, case bytes and legacy policy', async () => {
  const database = fixture();
  try {
    const password = await seed(database, { legacy: true });
    const runtime = createAccountAuthRuntime({ database, settings });
    const response = await login(runtime, password);
    assert.equal(response.status, 200);
    const cookie = cookiesOf(response);
    assert.match(cookie, /session_id=/);
    assert.equal(response.headers.getSetCookie().some(value => /session_data=/.test(value)), false);
    const context = await runtime.session(req(cookie));
    assert.equal(context.user.id, 'u_synthetic');
    assert.equal(context.user.email, 'MixedCase@example.invalid');
    assert.equal(context.user.email_verification_required, 0);
    assert.equal(context.user.email_verified_at, null);
    const lifetime = Date.parse(context.session.expires_at) - Date.parse(context.session.created_at);
    assert.ok(lifetime <= 86400000 && lifetime > 86399000);
    assert.match(context.session.csrf_secret, /^[a-f0-9]{64}$/);
    assert.equal(await runtime.session(req('session_id=' + context.session.token)), null);
    assert.equal(await runtime.session(req('session_id=' + 'a'.repeat(64))), null);
    const tampered = cookie.replace(/(session_id=)(.)/, (_, name, value) => name + (value === 'X' ? 'Y' : 'X'));
    assert.equal(await runtime.session(req(tampered)), null);
    database.prepare('DELETE FROM auth_sessions WHERE id=?').run(context.session.id);
    assert.equal(await runtime.session(req(cookie)), null);
    assert.equal(database.prepare('SELECT user_id FROM memberships').get().user_id, 'u_synthetic');
    assert.equal((await login(runtime, 'wrong')).status, 401);
  } finally { database.close(); }
});

test('unknown and provider-only password sign-in use maintained anti-timing hash outside the writer fence', async () => {
  const database = fixture();
  try {
    const password = await seed(database);
    database.exec("DELETE FROM auth_accounts WHERE provider_id='credential'");
    const runtime = createAccountAuthRuntime({ database, settings });
    assert.equal((await login(runtime, password)).status, 401);
    assert.equal((await runtime.call(req(), '/sign-in/email', { email: 'unknown@example.invalid', password })).status, 401);
    const result = await runtime.authDatabase.runRequest({ password }, async () => runtime.authDatabase.passwordHash('different-synthetic-password'));
    assert.equal(await verifyAccountPassword({ hash: result.response, password: 'different-synthetic-password' }), true);
    assert.equal(await verifyAccountPassword({ hash: result.response, password }), false);
  } finally { database.close(); }
});

test('default confirmation GET and unsafe/token routes cannot be reached', async () => {
  const database = fixture();
  try {
    await seed(database, { pending: true });
    const runtime = createAccountAuthRuntime({ database, settings });
    for (const path of ['/verify-email?token=synthetic', '/get-access-token', '/refresh-token',
      '/send-verification-email', '/update-user', '/delete-user', '/set-password', '/verify-password']) {
      const response = await runtime.auth.handler(new Request(origin + '/api/auth' + path, { headers: { Origin: origin } }));
      assert.equal(response.status, 404, path);
    }
    assert.equal(database.prepare('SELECT auth_email_verified FROM users').get().auth_email_verified, 0);
    assert.equal(database.prepare('SELECT email_verified_at FROM users').get().email_verified_at, null);
  } finally { database.close(); }
});

test('populated unimported database fails closed without automatically importing', () => {
  const database = fixture();
  database.exec('DELETE FROM auth_migration');
  assert.throws(() => createAccountAuthRuntime({ database, settings }), /AUTH_MIGRATION_REQUIRED/);
  assert.equal(database.prepare('SELECT count(*) AS n FROM auth_accounts').get().n, 0);
  database.close();
});

test('Google email authority distinguishes Gmail/HD from third-party verified claims', () => {
  assert.equal(googleProfilePolicy({ email: 'fixture@gmail.com', email_verified: true }).emailVerified, true);
  assert.equal(googleProfilePolicy({ email: 'fixture@workspace.invalid', email_verified: true, hd: 'workspace.invalid' }).emailVerified, true);
  assert.equal(googleProfilePolicy({ email: 'fixture@third.invalid', email_verified: true }).emailVerified, false);
  assert.equal(googleProfilePolicy({ email: 'fixture@workspace.invalid', email_verified: true, hd: 'another.invalid' }).emailVerified, false);
  assert.equal(googleProfilePolicy({ email: 'fixture@gmail.com', email_verified: false }).emailVerified, false);
});

test('Twitch uses fixed maintained generic PKCE exchange and client-bound identity hook', async () => {
  const database = fixture();
  try {
    const verifier = 'v'.repeat(64);
    let tokenExchanges = 0, expectedVerifier;
    globalThis.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.url === 'https://id.twitch.tv/oauth2/validate') return Response.json({ client_id: 'synthetic-client', user_id: 'subject', expires_in: 3600, scopes: ['user:read:email'] });
      if (request.url === 'https://api.twitch.tv/helix/users') return Response.json({ data: [{ id: 'subject', email: 'fixture@example.invalid' }] });
      assert.equal(request.url, 'https://id.twitch.tv/oauth2/token');
      tokenExchanges++;
      const body = new URLSearchParams(await request.text());
      assert.equal(crypto.createHash('sha256').update(body.get('code_verifier')).digest('base64url'), expectedVerifier);
      assert.equal(body.get('client_secret'), 'synthetic-client-secret');
      return Response.json({ access_token: 'synthetic-token', expires_in: 3600, token_type: 'bearer' });
    };
    const runtime = createAccountAuthRuntime({ database, settings: { ...settings,
      AUTH_TWITCH_CLIENT_ID: 'synthetic-client', AUTH_TWITCH_CLIENT_SECRET: 'synthetic-client-secret' } });
    const provider = (await runtime.auth.$context).socialProviders.find(provider => provider.id === 'twitch');
    const url = await provider.createAuthorizationURL({ state: 'synthetic-state', codeVerifier: verifier, redirectURI: origin + '/api/auth/callback/twitch' });
    assert.equal(url.origin, 'https://id.twitch.tv');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), crypto.createHash('sha256').update(verifier).digest('base64url'));
    assert.equal(url.searchParams.get('scope'), 'user:read:email');
    const start = await runtime.call(req(), '/sign-in/social', { provider: 'twitch', callbackURL: origin + '/app', disableRedirect: true });
    const started = new URL((await start.json()).url);
    expectedVerifier = started.searchParams.get('code_challenge');
    await runtime.call(req(cookiesOf(start), '/api/auth/callback/twitch?code=synthetic-code&state=' + started.searchParams.get('state')), '/callback/twitch');
    assert.equal(tokenExchanges, 1);
    globalThis.fetch = denyFetch;
    const valid = { client_id: 'synthetic-client', user_id: 'subject', expires_in: 3600, scopes: ['user:read:email'] };
    let count = 0;
    const profile = twitchUserInfo('synthetic-client', async url => {
      count++;
      if (url === 'https://id.twitch.tv/oauth2/validate') return { data: valid };
      assert.equal(url, 'https://api.twitch.tv/helix/users');
      return { data: { data: [{ id: 'subject', email: 'fixture@example.invalid' }] } };
    });
    assert.equal((await profile({ accessToken: 'synthetic-token', idToken: 'untrusted-ignored' })).emailVerified, false);
    assert.equal(count, 2);
    for (const invalid of [{ ...valid, client_id: 'other-client' }, { ...valid, expires_in: 0 }, { ...valid, scopes: [] }]) {
      const reject = twitchUserInfo('synthetic-client', async () => ({ data: invalid }));
      assert.equal(await reject({ accessToken: 'synthetic-token' }), null);
    }
    const mismatch = twitchUserInfo('synthetic-client', async url => ({ data: url.endsWith('/validate') ? valid : { data: [{ id: 'other', email: 'fixture@example.invalid' }] } }));
    assert.equal(await mismatch({ accessToken: 'synthetic-token' }), null);
  } finally { globalThis.fetch = denyFetch; database.close(); }
});

test('every account create/update hook strips all OAuth token material', async () => {
  const data = { providerId: 'google', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', idToken: 'synthetic-id', password: null };
  const options = createAccountAuthOptions({ database: {}, settings });
  for (const hook of [stripOAuthTokens, options.databaseHooks.account.create.before, options.databaseHooks.account.update.before]) {
    const result = (await hook(data)).data;
    assert.equal(result.accessToken, null); assert.equal(result.refreshToken, null); assert.equal(result.idToken, null);
  }
});

test('public mapper registers no raw framework route, fallback or verification GET', () => {
  const routes = [];
  installAccountAuth({ addRoute: (method, path) => routes.push([method, path]), json() {}, readBody() {},
    getRuntime() {}, database: {}, authUser() {}, settings });
  assert.ok(routes.some(([method, path]) => method === 'POST' && path === '/api/auth/register'));
  assert.ok(routes.some(([method, path]) => method === 'GET' && path === '/api/auth/callback/google'));
  for (const [, path] of routes) assert.equal(['/api/auth/verify-email', '/api/auth/sign-in/social',
    '/api/auth/get-access-token', '/api/auth/auth0/start', '/api/auth/auth0/callback'].includes(path), false, path);
});

test('originless provider navigation maps to a same-origin framework POST only after foreign-origin gates', async () => {
  const database = fixture();
  const providerSettings = { ...settings, AUTH_GOOGLE_CLIENT_ID: 'synthetic-navigation-client',
    AUTH_GOOGLE_CLIENT_SECRET: 'synthetic-navigation-secret' };
  const routes = new Map();
  globalThis.fetch = async (input, init) => {
    throw new Error('INIT_OR_AUTHORIZATION_MUST_NOT_FETCH');
  };
  try {
    const runtime = createAccountAuthRuntime({ database, settings: providerSettings });
    installAccountAuth({ addRoute: (method, path, handler) => routes.set(method + ' ' + path, handler),
      json: (_res, data, status) => ({ data, status }), readBody() {}, getRuntime: () => runtime,
      database, authUser() {}, settings: providerSettings });
    const start = routes.get('GET /api/auth/google/start');
    const response = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end() {} };
    await start({ method: 'GET', url: '/api/auth/google/start?intent=signup', headers: {},
      socket: { remoteAddress: 'synthetic-navigation' } }, response);
    assert.equal(response.status, 302);
    const authorization = new URL(response.headers.Location);
    assert.equal(authorization.origin, 'https://accounts.google.com');
    assert.equal(authorization.searchParams.get('redirect_uri'), origin + '/api/auth/callback/google');
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    for (const headers of [{ origin: 'https://foreign.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
      const denied = await start({ method: 'GET', url: '/api/auth/google/start', headers }, {});
      assert.equal(denied.status, 403);
    }
  } finally { globalThis.fetch = denyFetch; database.close(); }
});

test('maintained generic Google callback verifies signatures/nonces and binds explicit links to the exact session', async () => {
  const database = fixture();
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'synthetic-key', alg: 'RS256', use: 'sig' };
  let invalidSignature = false;
  let expectedNonce;
  let claimOverrides = {};
  let omitIdToken = false;
  let facebookExchanges = 0;
  let googleExchanges = 0;
  const jwt = () => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'synthetic-key' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: 'synthetic-google-client',
      sub: 'synthetic-google-subject', email: 'mixedcase@example.invalid', email_verified: true,
      nonce: expectedNonce,
      name: 'Synthetic Google', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
      ...claimOverrides })).toString('base64url');
    const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), privateKey).toString('base64url');
    return `${header}.${claims}.${invalidSignature ? (signature[0] === 'X' ? 'Y' : 'X') + signature.slice(1) : signature}`;
  };
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === 'https://graph.facebook.com/v25.0/oauth/access_token') {
      facebookExchanges++;
      return Response.json({ access_token: 'synthetic-facebook-token' });
    }
    if (request.url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json({ keys: [jwk] });
    assert.equal(request.url, 'https://oauth2.googleapis.com/token');
    googleExchanges++;
    const body = new URLSearchParams(await request.text());
    assert.ok(body.get('code_verifier'));
    return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh',
      ...(!omitIdToken ? { id_token: jwt() } : {}), expires_in: 3600, token_type: 'bearer' });
  };
  try {
    const password = await seed(database);
    const runtime = createAccountAuthRuntime({ database, settings: { ...settings,
      AUTH_GOOGLE_CLIENT_ID: 'synthetic-google-client', AUTH_GOOGLE_CLIENT_SECRET: 'synthetic-google-secret',
      AUTH_FACEBOOK_CLIENT_ID: 'synthetic-facebook-client', AUTH_FACEBOOK_CLIENT_SECRET: 'synthetic-facebook-secret' } });
    const first = await login(runtime, password), firstCookie = cookiesOf(first);
    const second = await login(runtime, password), secondCookie = cookiesOf(second);
    async function start(path, cookie) {
      const response = await runtime.call(req(cookie), path, { provider: 'google', callbackURL: origin + '/app', disableRedirect: true });
      assert.equal(response.status, 200);
      const url = new URL((await response.json()).url);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      expectedNonce = url.searchParams.get('nonce');
      assert.ok(expectedNonce);
      return { state: url.searchParams.get('state'), cookie: cookie + '; ' + cookiesOf(response) };
    }
    async function callback(flow, cookie = flow.cookie) {
      return runtime.call(req(cookie, '/api/auth/callback/google?code=synthetic-code&state=' + encodeURIComponent(flow.state)), '/callback/google');
    }
    assert.equal((await runtime.call(req(), '/link-social', { provider: 'google' })).status, 401);
    // Deliberately bypass the APP-owned start wrapper for this negative only:
    // SDK state without our provider binding must never reach token exchange.
    const unboundStart = await runtime.auth.handler(new Request(origin + '/api/auth/sign-in/social', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'google', callbackURL: origin + '/app', disableRedirect: true }),
    }));
    assert.equal(unboundStart.status, 200);
    const unboundURL = new URL((await unboundStart.json()).url);
    const beforeUnbound = googleExchanges;
    const unboundCallback = await callback({ state: unboundURL.searchParams.get('state'), cookie: cookiesOf(unboundStart) });
    assert.notEqual(unboundCallback.headers.get('location'), origin + '/app');
    assert.equal(googleExchanges, beforeUnbound, 'missing APP provider binding refuses before token fetch');
    const wrongProvider = await start('/link-social', firstCookie);
    const crossProvider = await runtime.call(req(wrongProvider.cookie,
      '/api/auth/callback/facebook?code=synthetic-code&state=' + encodeURIComponent(wrongProvider.state)), '/callback/facebook');
    assert.notEqual(crossProvider.headers.get('location'), origin + '/app');
    assert.equal(facebookExchanges, 0, 'Google state cannot authorize any Facebook token exchange');
    const implicit = await start('/sign-in/social', '');
    assert.notEqual((await callback(implicit)).headers.get('location'), origin + '/app');
    assert.equal(database.prepare("SELECT count(*) AS n FROM auth_accounts WHERE provider_id='google'").get().n, 0);
    const mismatched = await start('/link-social', firstCookie);
    const wrongSessionCookie = mismatched.cookie.replace(firstCookie, secondCookie);
    const denied = await callback(mismatched, wrongSessionCookie);
    assert.equal(denied.status, 302);
    assert.notEqual(denied.headers.get('location'), origin + '/app');
    assert.equal(database.prepare("SELECT count(*) AS n FROM auth_accounts WHERE provider_id='google'").get().n, 0);

    const invalid = await start('/link-social', firstCookie);
    invalidSignature = true;
    assert.notEqual((await callback(invalid)).headers.get('location'), origin + '/app');
    invalidSignature = false;
    assert.equal(database.prepare("SELECT count(*) AS n FROM auth_accounts WHERE provider_id='google'").get().n, 0);

    for (const invalidClaims of [{ nonce: undefined }, { nonce: 'wrong-nonce' }, { iss: 'https://other.invalid' },
      { aud: 'other-client' }, { azp: 'other-client' }, { aud: ['synthetic-google-client', 'other-client'] },
      { exp: Math.floor(Date.now() / 1000) - 60 }, { iat: undefined }, { iat: '123' },
      { iat: Math.floor(Date.now() / 1000) + 3600 }, { iat: Math.floor(Date.now() / 1000) - 3601 }, { exp: undefined }, { exp: '9999999999' },
      { nbf: Math.floor(Date.now() / 1000) + 3600 }, { sub: '' }]) {
      const attempt = await start('/link-social', firstCookie);
      claimOverrides = invalidClaims;
      assert.notEqual((await callback(attempt)).headers.get('location'), origin + '/app');
      assert.equal(database.prepare("SELECT count(*) AS n FROM auth_accounts WHERE provider_id='google'").get().n, 0);
    }
    claimOverrides = {};
    const missing = await start('/link-social', firstCookie);
    omitIdToken = true;
    assert.notEqual((await callback(missing)).headers.get('location'), origin + '/app');
    omitIdToken = false;

    // Different provider email is allowed only in this explicit, fresh,
    // exact-session-bound link; the local identity and policy remain unchanged.
    claimOverrides = { email: 'other-owned@gmail.com', iss: 'accounts.google.com' };

    const flow = await start('/link-social', firstCookie);
    assert.equal((await callback(flow)).headers.get('location'), origin + '/app');
    const stored = database.prepare("SELECT * FROM auth_accounts WHERE provider_id='google'").get();
    assert.equal(stored.user_id, 'u_synthetic');
    assert.equal(stored.account_id, 'synthetic-google-subject');
    assert.equal(stored.issuer, 'https://accounts.google.com');
    assert.equal(stored.access_token, null); assert.equal(stored.refresh_token, null); assert.equal(stored.id_token, null);
    assert.equal(database.prepare('SELECT auth_email_verified FROM users').get().auth_email_verified, 0);
    assert.equal(database.prepare('SELECT email FROM users').get().email, 'MixedCase@example.invalid');
    assert.equal(database.prepare('SELECT email_verified_at FROM users').get().email_verified_at, null);
    assert.equal(database.prepare('SELECT workspace_id FROM memberships').get().workspace_id, 'w_synthetic');
    assert.notEqual((await callback(flow)).headers.get('location'), origin + '/app', 'state is one-use');
    const simultaneous = await start('/sign-in/social', '');
    const outcomes = await Promise.all([callback(simultaneous), callback(simultaneous)]);
    assert.equal(outcomes.filter(response => response.headers.get('location') === origin + '/app').length, 1);
    assert.equal(database.prepare("SELECT count(*) AS n FROM auth_accounts WHERE provider_id='google'").get().n, 1);
    for (const query of ['', '?state=', '?state=x&state=y', '?state=bad%20state']) {
      const malformed = await runtime.call(req('', '/api/auth/callback/google' + query), '/callback/google');
      assert.equal(malformed.status, 400);
      assert.deepEqual(await malformed.json(), { error: 'AUTH_REQUEST_FAILED' });
    }
    database.exec("DELETE FROM auth_accounts WHERE provider_id='credential'");
    const unlinkLast = await runtime.call(req(firstCookie), '/unlink-account', { providerId: 'google' });
    assert.equal(unlinkLast.status, 400);
    assert.equal(database.prepare("SELECT count(*) AS n FROM auth_accounts WHERE provider_id='google'").get().n, 1);
  } finally { globalThis.fetch = denyFetch; database.close(); }
});

async function withFileRuntime(action, { reserveFailure = false, sendFailure = false, verificationEnabled = true } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'emberstage-auth-runtime-'));
  const filename = path.join(directory, 'synthetic.db');
  const database = fixture(filename);
  let sent = 0;
  let reserveCalls = 0;
  let usersAtAvailability;
  const runtime = createAccountAuthRuntime({ database, filename, settings,
    verificationAvailable: () => {
      usersAtAvailability = runtime.authDatabase.connection.prepare('SELECT count(*) AS n FROM users').get().n;
      return verificationEnabled;
    },
    reserveVerification(userId, connection) {
      reserveCalls++;
      assert.notEqual(connection, database, 'business reservation must use dedicated auth handle');
      assert.equal(authTransactionOpen(), true);
      const token = 'synthetic-verification-token';
      connection.prepare('INSERT INTO email_verifications VALUES (?,?,?,?)').run(userId, token, new Date(Date.now() + 86400000).toISOString(), new Date().toISOString());
      connection.prepare('INSERT INTO email_send_attempts VALUES (?,?)').run(userId, Date.now());
      if (reserveFailure) throw new Error(typeof reserveFailure === 'string' ? reserveFailure : 'SYNTHETIC_RESERVATION_FAILURE');
      return token;
    },
    async sendVerification() {
      assert.equal(authTransactionOpen(), false, 'delivery must occur only after commit/fence release');
      sent++;
      return !sendFailure;
    },
  });
  try { return await action({ database, runtime, sent: () => sent, reserveCalls: () => reserveCalls,
    usersAtAvailability: () => usersAtAvailability }); }
  finally {
    await runtime.authDatabase.close();
    database.close();
    fs.rmSync(directory, { recursive: true });
  }
}
const signup = runtime => runtime.call(req(), '/sign-up/email', { email: 'new@example.invalid',
  password: 'synthetic-password-123', name: 'Synthetic New', workspaceName: 'Exact Workspace' });

test('public adapter transaction atomically creates user/workspace/owner/reservation/credential/session on two file handles', async () => {
  await withFileRuntime(async ({ database, runtime, sent }) => {
    const response = await signup(runtime);
    assert.equal(response.status, 200, await response.clone().text());
    const user = database.prepare('SELECT * FROM users').get();
    assert.match(user.id, /^u_/);
    assert.equal(user.email, 'new@example.invalid');
    assert.equal(user.password_hash, '');
    assert.equal(user.has_password, 1);
    assert.equal(user.email_verification_required, 1);
    assert.equal(user.email_verified_at, null);
    assert.equal(user.auth_email_verified, 0);
    assert.equal(database.prepare('SELECT name FROM workspaces').get().name, 'Exact Workspace');
    assert.equal(database.prepare('SELECT user_id,role FROM memberships').get().user_id, user.id);
    assert.equal(database.prepare('SELECT role FROM memberships').get().role, 'owner');
    const account = database.prepare('SELECT * FROM auth_accounts').get();
    assert.equal(account.issuer, 'emberstage');
    assert.equal(await verifyAccountPassword({ hash: account.password, password: 'synthetic-password-123' }), true);
    assert.equal(account.password.startsWith('emberstage-v1:'), false);
    assert.equal(database.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 1);
    assert.equal(database.prepare('SELECT count(*) AS n FROM email_verifications').get().n, 1);
    assert.equal(sent(), 1);
    assert.equal(authTransactionOpen(), false);
    const prepare = database.prepare.bind(database);
    const reads = [];
    database.prepare = sql => { reads.push(sql); return prepare(sql); };
    const context = await runtime.session(req(cookiesOf(response)));
    assert.equal(context.user.id, user.id);
    assert.ok(reads.includes('SELECT * FROM users WHERE id = ?'));
    assert.ok(reads.includes('SELECT * FROM auth_sessions WHERE id = ? AND user_id = ?'));
  });
});

test('workspace, reservation, credential and session failures leave no partial signup on either file connection', async () => {
  for (const table of ['workspaces', 'auth_accounts', 'auth_sessions', 'reservation']) {
    await withFileRuntime(async ({ database, runtime, sent, reserveCalls }) => {
      const observed = [];
      runtime.authDatabase.connection.function('synthetic_observe', () => {
        observed.push(Object.fromEntries(['users', 'workspaces', 'memberships', 'auth_accounts', 'email_verifications']
          .map(name => [name, runtime.authDatabase.connection.prepare(`SELECT count(*) AS n FROM ${name}`).get().n])));
        return 0;
      });
      if (table !== 'reservation') database.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON ${table}
        BEGIN SELECT synthetic_observe(); SELECT RAISE(ABORT,'SYNTHETIC_FAILURE'); END;`);
      const logs = [];
      const previous = console.error;
      console.error = (...args) => logs.push(args);
      let response;
      try { response = await signup(runtime); } finally { console.error = previous; }
      assert.ok(response.status >= 400, table);
      assert.deepEqual(await response.json(), { error: 'AUTH_REQUEST_FAILED' });
      assert.equal(logs.length, 0, 'no unconditional error stack or payload logging');
      if (table === 'reservation') assert.equal(reserveCalls(), 1, 'failure reached reservation after inserts');
      else {
        assert.equal(observed.length, 1, 'actual insert reached the failing trigger');
        assert.equal(observed[0].users, 1, 'user had already been inserted within the transaction');
        if (table !== 'workspaces') {
          assert.equal(observed[0].workspaces, 1);
          assert.equal(observed[0].memberships, 1);
          assert.equal(observed[0].email_verifications, 1);
        }
        if (table === 'auth_sessions') assert.equal(observed[0].auth_accounts, 1);
      }
      for (const connection of [database, runtime.authDatabase.connection]) {
        for (const name of ['users', 'workspaces', 'memberships', 'auth_accounts', 'auth_sessions',
          'email_verifications', 'email_send_attempts', 'audit_records']) {
          assert.equal(connection.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0, `${table}:${name}`);
        }
      }
      assert.equal(sent(), 0);
      assert.equal(authTransactionOpen(), false);
    }, { reserveFailure: table === 'reservation' });
  }
});

test('uncertain verification delivery retains the committed pending account and reservation', async () => {
  await withFileRuntime(async ({ database, runtime, sent }) => {
    const response = await signup(runtime);
    assert.equal(response.status, 200);
    assert.equal(response.emberstageProvisioned[0].verificationEmailSent, false);
    assert.equal(database.prepare('SELECT count(*) AS n FROM users').get().n, 1);
    assert.equal(database.prepare('SELECT count(*) AS n FROM memberships').get().n, 1);
    assert.equal(database.prepare('SELECT count(*) AS n FROM email_verifications').get().n, 1);
    assert.equal(sent(), 1);
  }, { sendFailure: true });
});

test('missing SES rejects after transactional user insertion and rolls back all signup state', async () => {
  await withFileRuntime(async ({ database, runtime, sent, reserveCalls, usersAtAvailability }) => {
    const response = await signup(runtime);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'VERIFICATION_EMAIL_UNAVAILABLE' });
    assert.equal(usersAtAvailability(), 1, 'the availability gate ran within the real user transaction');
    for (const name of ['users', 'workspaces', 'memberships', 'auth_accounts', 'auth_sessions', 'email_verifications']) {
      assert.equal(database.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0);
    }
    assert.equal(reserveCalls(), 0);
    assert.equal(sent(), 0);
  }, { verificationEnabled: false });
});

test('quota business marker survives framework wrapping as 429 with every signup write rolled back', async () => {
  await withFileRuntime(async ({ database, runtime, reserveCalls }) => {
    const response = await signup(runtime);
    assert.equal(response.status, 429);
    assert.deepEqual(await response.json(), { error: 'VERIFICATION_EMAIL_RATE_LIMITED' });
    assert.equal(reserveCalls(), 1);
    for (const name of ['users', 'workspaces', 'memberships', 'auth_accounts', 'auth_sessions', 'email_verifications', 'email_send_attempts']) {
      assert.equal(database.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0);
    }
  }, { reserveFailure: 'VERIFICATION_EMAIL_RATE_LIMITED' });
});

test('register/login facade rejects malformed types, control bytes and invalid canonical addresses before framework dispatch', async () => {
  const routes = new Map();
  installAccountAuth({ addRoute: (method, path, handler) => routes.set(method + ' ' + path, handler),
    json: (_res, data, status = 200) => ({ data, status }), readBody: async req => JSON.stringify(req.payload),
    getRuntime: () => { throw new Error('UNEXPECTED_FRAMEWORK_DISPATCH'); }, database: {}, authUser() {}, settings });
  const bad = [null, { email: {} }, { email: 'two@@example.invalid' }, { email: 'bad name@example.invalid' },
    { email: 'bad\0@example.invalid' }, { email: 'bad\nname@example.invalid' }, { email: 'a'.repeat(255) + '@example.invalid' },
    { email: 'valid@example.invalid', password: [] }];
  let peer = 0;
  for (const route of ['register', 'login']) for (const payload of bad) {
    const request = { headers: { origin }, socket: { remoteAddress: `synthetic-${++peer}` },
      payload: payload === null ? null : { password: 'synthetic-password-123', workspaceName: 'Synthetic', ...payload } };
    const result = await routes.get(`POST /api/auth/${route}`)(request, {});
    assert.equal(result.status, 400);
    assert.deepEqual(result.data, { error: 'AUTH_REQUEST_FAILED' });
  }
  for (const payload of bad.slice(0, -1).filter(value => value?.email)) {
    assert.equal(googleProfilePolicy({ email: payload.email, email_verified: true }).email, null);
  }
});

test('validated known Twitch subject can retain stored email when provider omits it; unknown subjects cannot', async () => {
  const database = fixture();
  let subject = 'known-twitch-subject';
  let providedEmail;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url === 'https://id.twitch.tv/oauth2/validate') return Response.json({
      client_id: 'synthetic-client', user_id: subject, expires_in: 3600, scopes: ['user:read:email'] });
    assert.equal(request.url, 'https://api.twitch.tv/helix/users');
    return Response.json({ data: [{ id: subject, display_name: 'Synthetic Twitch', email: providedEmail }] });
  };
  try {
    await seed(database, { pending: true });
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO auth_accounts(id,account_id,provider_id,user_id,issuer,created_at,updated_at)
      VALUES ('a_twitch','known-twitch-subject','twitch','u_synthetic','https://id.twitch.tv',?,?)`).run(now, now);
    const runtime = createAccountAuthRuntime({ database, settings: { ...settings,
      AUTH_TWITCH_CLIENT_ID: 'synthetic-client', AUTH_TWITCH_CLIENT_SECRET: 'synthetic-secret' } });
    const provider = (await runtime.auth.$context).socialProviders.find(provider => provider.id === 'twitch');
    const result = await provider.getUserInfo({ accessToken: 'synthetic-token' });
    assert.equal(result.user.email, 'mixedcase@example.invalid');
    assert.equal(result.user.emailVerified, false);
    const user = database.prepare('SELECT * FROM users').get();
    assert.equal(user.email, 'MixedCase@example.invalid');
    assert.equal(user.email_verification_required, 1);
    assert.equal(user.email_verified_at, null);
    subject = 'unknown-twitch-subject';
    assert.equal(await provider.getUserInfo({ accessToken: 'synthetic-token' }), null);
    subject = 'known-twitch-subject';
    providedEmail = 'bad@@example.invalid';
    assert.equal(await provider.getUserInfo({ accessToken: 'synthetic-token' }), null, 'malformed present email cannot invoke known-subject fallback');
    assert.equal(database.prepare('SELECT count(*) AS n FROM users').get().n, 1);
  } finally { globalThis.fetch = denyFetch; database.close(); }
});

test('bounded generic app/subject-validated Facebook can retain only an existing identity email when profile omits it', async () => {
  const database = fixture();
  let subject = 'known-facebook-subject', providedEmail;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://graph.facebook.com');
    if (url.pathname === '/v25.0/debug_token') return Response.json({ data: {
      is_valid: true, app_id: 'synthetic-facebook-client', user_id: subject } });
    assert.equal(url.pathname, '/v25.0/me');
    return Response.json({ id: subject, name: 'Synthetic Facebook', email: providedEmail,
      picture: { data: { url: 'https://image.invalid/synthetic' } } });
  };
  try {
    await seed(database, { pending: true });
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO auth_accounts(id,account_id,provider_id,user_id,issuer,created_at,updated_at)
      VALUES ('a_facebook','known-facebook-subject','facebook','u_synthetic','https://www.facebook.com',?,?)`).run(now, now);
    const runtime = createAccountAuthRuntime({ database, settings: { ...settings,
      AUTH_FACEBOOK_CLIENT_ID: 'synthetic-facebook-client', AUTH_FACEBOOK_CLIENT_SECRET: 'synthetic-facebook-secret' } });
    const provider = (await runtime.auth.$context).socialProviders.find(provider => provider.id === 'facebook');
    const authorization = await provider.createAuthorizationURL({ state: 'synthetic', codeVerifier: 'v'.repeat(64), redirectURI: origin + '/api/auth/callback/facebook' });
    assert.equal(authorization.pathname, '/v25.0/dialog/oauth');
    assert.equal(authorization.searchParams.has('code_challenge'), false);
    assert.equal(await provider.getUserInfo({ accessToken: 'synthetic-token', idToken: 'limited-login' }), null);
    const result = await provider.getUserInfo({ accessToken: 'synthetic-token' });
    assert.equal(result.user.email, 'mixedcase@example.invalid');
    assert.equal(result.user.emailVerified, false);
    assert.equal(database.prepare('SELECT email_verification_required FROM users').get().email_verification_required, 1);
    subject = 'unknown-facebook-subject';
    assert.equal(await provider.getUserInfo({ accessToken: 'synthetic-token' }), null);
    subject = 'known-facebook-subject';
    providedEmail = 'invalid@@example.invalid';
    assert.equal(await provider.getUserInfo({ accessToken: 'synthetic-token' }), null);
  } finally { globalThis.fetch = denyFetch; database.close(); }
});

test('Facebook opaque binding rejects invalid app/subject but preserves native zero-expiry policy', async () => {
  const valid = { is_valid: true, app_id: 'client', user_id: 'subject', expires_at: 0 };
  const fetcher = (debug = valid, profile = { id: 'subject', email: 'fixture@example.invalid' }) => async input => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://graph.facebook.com');
    if (url.pathname === '/v25.0/debug_token') {
      assert.deepEqual([...url.searchParams.keys()].sort(), ['access_token', 'input_token']);
      assert.equal(url.searchParams.get('access_token'), 'client|secret');
      return { data: { data: debug } };
    }
    assert.equal(url.pathname, '/v25.0/me');
    assert.deepEqual([...url.searchParams.keys()].sort(), ['access_token', 'fields']);
    return { data: profile };
  };
  const hook = facebookUserInfo('client', 'secret', 'v25.0', fetcher());
  assert.equal((await hook({ accessToken: 'opaque' })).emailVerified, false);
  for (const invalid of [{ ...valid, is_valid: false }, { ...valid, is_valid: 'true' },
    { ...valid, app_id: 'other' }, { ...valid, user_id: '' }, { ...valid, user_id: 123 }]) {
    assert.equal(await facebookUserInfo('client', 'secret', 'v25.0', fetcher(invalid))({ accessToken: 'opaque' }), null);
  }
  assert.equal(await facebookUserInfo('client', 'secret', 'v25.0', fetcher(valid, { id: 'other', email: 'fixture@example.invalid' }))({ accessToken: 'opaque' }), null);
});

test('open native auth transaction isolates uncommitted user and fails application writers fast', async () => {
  await withFileRuntime(async ({ database, runtime }) => {
    const context = await runtime.auth.$context;
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const ready = new Promise(resolve => { entered = resolve; });
    const work = runtime.authDatabase.runRequest({ workspaceName: 'Held Synthetic' }, () => context.adapter.transaction(async transaction => {
      const now = new Date();
      await transaction.create({ model: 'user', data: { name: 'Held', email: 'held@example.invalid',
        emailVerified: false, createdAt: now, updatedAt: now, legacyEmail: 'held@example.invalid',
        legacyPasswordHash: '', hasPassword: 0, verificationRequired: 1 } });
      entered();
      await gate;
      return 'committed';
    }));
    await ready;
    try {
      assert.equal(authTransactionOpen(), true);
      assert.equal(database.prepare('SELECT count(*) AS n FROM users').get().n, 0);
      assert.equal(runtime.authDatabase.connection.prepare('SELECT count(*) AS n FROM users').get().n, 1);
      await runWithAppWriteContext(async () => {
        const before = Date.now();
        assert.throws(() => assertAppWriteAllowed(), /AUTH_DB_BUSY/);
        assert.ok(Date.now() - before < 100);
        assert.equal(appWriteWasBlocked(), true);
      });
      await assert.rejects(runtime.authDatabase.passwordHash('missing-slot'), /AUTH_PASSWORD_PREHASH_REQUIRED/);
    } finally { release(); }
    await work;
    assert.equal(authTransactionOpen(), false);
    assert.equal(database.prepare('SELECT count(*) AS n FROM users').get().n, 1);
  });
});
