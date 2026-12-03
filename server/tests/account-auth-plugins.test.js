import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

process.env.DATABASE_URL = ':memory:';
process.env.ENCRYPTION_SECRET = 'test-secret-key-must-be-long-and-secure-32-bytes!';
process.env.AUTH_SECRET = 'synthetic-auth-secret-distinct-from-encryption-32-bytes!';
process.env.APP_BASE_URL = 'http://127.0.0.1:3000';
process.env.SES_FROM_EMAIL = 'verified@example.invalid';
process.env.FAKE_WORKERS = 'true';
process.env.AUTH_HIBP_ENABLED = 'false';

const { handleRequest } = await import('../src/server.js');
const { initDatabase, db } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { mailer } = await import('../src/ses-mailer.js');
const { createAccountAuthOptions, createAccountAuthRuntime } = await import('../src/account-auth.js');
const { registerVerified } = await import('./verification-fixture.js');

const sentEmails = [];
const fixtureSend = mailer.send;
mailer.send = async (payload) => { sentEmails.push(payload); return fixtureSend(payload); };

initDatabase();

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(handleRequest);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      process.env.APP_BASE_URL = baseUrl;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function parseCookies(headers) {
  const out = {};
  for (const sc of headers.getSetCookie()) {
    const pair = sc.split(';')[0];
    const eq = pair.indexOf('=');
    if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

function cookieString(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = [];
  let bits = 0, value = 0;
  for (const char of secret.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >> bits) & 0xff); }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = crypto.createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

test('auth config advertises Better Auth plugin features', async () => {
  const res = await fetch(`${baseUrl}/api/auth/config`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.features.twoFactor, false);
  assert.equal(body.twitch, undefined);
  assert.equal(body.features.magicLink, true);
  assert.equal(body.features.emailOtp, true);
  assert.equal(body.features.multiSession, true);
  assert.equal(body.features.captcha, false);
});

test('2FA enrollment is unavailable while magicLink, emailOTP, multiSession, and admin remain available', async () => {
  const email = 'plugins-owner@example.invalid';
  const password = 'StrongPassword123!';
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, workspaceName: 'Plugin WS' })
  });
  assert.equal(reg.status, 201);
  const regBody = await reg.json();
  const cookies = parseCookies(reg.headers);
  const cookieHeader = cookieString(cookies);

  // Two-factor enrollment is intentionally unavailable at launch.
  const enable2fa = await fetch(`${baseUrl}/api/auth/two-factor/enable`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieHeader, 'X-CSRF-Token': cookies._csrf },
    body: JSON.stringify({ password })
  });
  assert.equal(enable2fa.status, 503);
  assert.deepEqual(await enable2fa.json(), { error: 'AUTH_FEATURE_UNAVAILABLE' });

  // 2. magicLink send + verify
  sentEmails.length = 0;
  const mlSend = await fetch(`${baseUrl}/api/auth/magic-link/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ email, callbackURL: '/app' })
  });
  assert.equal(mlSend.status, 200);
  assert.equal(sentEmails.length, 1);
  const magicUrl = new URL(sentEmails[0].link);
  const mlToken = magicUrl.searchParams.get('token');
  assert.ok(mlToken);
  const mlVerify = await fetch(`${baseUrl}/api/auth/magic-link/verify?token=${encodeURIComponent(mlToken)}`, { redirect: 'manual' });
  assert.equal(mlVerify.status, 302);
  const mlCookies = parseCookies(mlVerify.headers);
  assert.ok(mlCookies.session_id && mlCookies._csrf);

  // 3. emailOTP send + verify
  sentEmails.length = 0;
  const otpSend = await fetch(`${baseUrl}/api/auth/email-otp/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ email, type: 'sign-in' })
  });
  assert.equal(otpSend.status, 200);
  assert.equal(sentEmails.length, 1);
  const otp = new URL(sentEmails[0].link).hash.split('=')[1];
  assert.ok(/^\d{6}$/.test(otp));
  const otpVerify = await fetch(`${baseUrl}/api/auth/email-otp/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ email, otp })
  });
  assert.equal(otpVerify.status, 200);
  const otpCookies = parseCookies(otpVerify.headers);
  assert.ok(otpCookies.session_id && otpCookies._csrf);

  // 4. multiSession list
  const msList = await fetch(`${baseUrl}/api/auth/multi-session/list`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(msList.status, 200);
  const sessions = await msList.json();
  assert.ok(Array.isArray(sessions) && sessions.length >= 1);

  // 5. admin denied for regular user, allowed for admin role
  const adminDenied = await fetch(`${baseUrl}/api/auth/admin/users`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(adminDenied.status, 403);
  db.run("UPDATE users SET auth_role = 'admin' WHERE id = ?", [regBody.user.id]);
  const adminAllowed = await fetch(`${baseUrl}/api/auth/admin/users`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(adminAllowed.status, 200);
  const listed = await adminAllowed.json();
  assert.ok(Array.isArray(listed.users) && listed.users.some((u) => u.email === email));
});

test('legacy 2FA login challenge cookies survive the facade and verification refreshes session CSRF', async () => {
  const email = 'existing-2fa-owner@example.invalid';
  const password = 'StrongPassword123!';
  const reg = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, workspaceName: '2FA Compatibility' })
  });
  assert.equal(reg.status, 201);
  const accountCookies = parseCookies(reg.headers);
  const runtime = createAccountAuthRuntime({ database: db, filename: ':memory:' });
  const runtimeRequest = (cookie) => ({
    url: `${baseUrl}/api/auth`,
    method: 'POST',
    headers: { origin: baseUrl, 'content-type': 'application/json', cookie,
      'x-csrf-token': accountCookies._csrf },
    socket: { remoteAddress: '127.0.0.1' }
  });
  const setup = await runtime.call(runtimeRequest(cookieString(accountCookies)), '/two-factor/enable', { password, method: 'totp' });
  assert.equal(setup.status, 200);
  const secret = new URL((await setup.json()).totpURI).searchParams.get('secret');
  assert.ok(secret);
  const enrollment = await runtime.call(runtimeRequest(cookieString(accountCookies)), '/two-factor/verify-totp', { code: totp(secret) });
  assert.equal(enrollment.status, 200);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ email, password })
  });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), { twoFactorRequired: true, methods: ['totp'] });
  const challengeCookies = parseCookies(login.headers);
  assert.ok(Object.keys(challengeCookies).some((name) => name !== 'session_id' && name !== '_csrf'));
  assert.equal(challengeCookies.session_id || '', '', 'challenge must not be an authenticated session');

  const verify = await fetch(`${baseUrl}/api/auth/two-factor/verify-totp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieString(challengeCookies) },
    body: JSON.stringify({ code: totp(secret) })
  });
  assert.equal(verify.status, 200);
  const verifiedCookies = parseCookies(verify.headers);
  assert.ok(verifiedCookies.session_id && verifiedCookies._csrf);
  const logout = await fetch(`${baseUrl}/api/auth/logout`, {
    method: 'POST', headers: { Origin: baseUrl, Cookie: cookieString(verifiedCookies), 'X-CSRF-Token': verifiedCookies._csrf }
  });
  assert.equal(logout.status, 200, 'verified challenge session carries a matching CSRF cookie');
});

test('conditional haveIBeenPwned and captcha plugins register when configured', () => {
  const opts = createAccountAuthOptions({
    database: {},
    settings: {
      APP_BASE_URL: 'http://127.0.0.1:3000',
      AUTH_SECRET: 'synthetic-auth-secret-distinct-from-encryption-32-bytes!',
      ENCRYPTION_SECRET: 'test-secret-key-must-be-long-and-secure-32-bytes!',
      AUTH_HIBP_ENABLED: true,
      TURNSTILE_SITE_KEY: 'turnstile-site',
      TURNSTILE_SECRET_KEY: 'turnstile-secret',
    }
  });
  const ids = opts.plugins.map((p) => p.id);
  assert.ok(ids.includes('have-i-been-pwned') || ids.includes('haveIBeenPwned'));
  assert.ok(ids.includes('captcha'));
});
