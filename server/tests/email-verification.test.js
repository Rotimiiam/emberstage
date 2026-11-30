import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = ':memory:';
process.env.ENCRYPTION_SECRET = 'isolated-email-verification-test-secret';
process.env.AUTH_SECRET = 'isolated-email-verification-signing-secret-at-least32';
process.env.APP_BASE_URL = 'https://account.example.com';
process.env.SES_FROM_EMAIL = 'verified@example.com';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const { handleRequest } = await import('../src/server.js');
const { db, initDatabase } = await import('../src/db.js');
const { mailer } = await import('../src/ses-mailer.js');
const { hashPassword } = await import('../src/crypto-utils.js');
initDatabase();
let server, baseUrl, messages;
const password = 'Password123!';
const epoch = Date.now();
let clock = 0;

async function start() {
  server = http.createServer(handleRequest);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}
test.before(start);
test.after(() => new Promise(resolve => server.close(resolve)));
test.beforeEach(t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch + (++clock) * 70_000 });
  db.exec('DELETE FROM users; DELETE FROM workspaces;');
  messages = [];
  mailer.send = async message => { messages.push(message); };
  process.env.SES_FROM_EMAIL = 'verified@example.com';
  process.env.APP_BASE_URL = 'https://account.example.com';
  process.env.NODE_ENV = 'test';
});

function headers(cookies, csrf = true) {
  const result = { 'Content-Type': 'application/json', Origin: process.env.APP_BASE_URL };
  if (cookies) {
    result.Cookie = cookies;
    if (csrf) result['X-CSRF-Token'] = /(?:^|; )_csrf=([^;]+)/.exec(cookies)[1];
  }
  return result;
}
async function request(path, body, cookies, csrf = true) {
  return fetch(baseUrl + path, { method: body === undefined ? 'GET' : 'POST', headers: headers(cookies, csrf),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function cookiesOf(res) { return res.headers.getSetCookie().map(value => value.split(';')[0]).join('; '); }
function tokenOf(message = messages.at(-1)) { return new URL(message.link).hash.slice('#verify-email='.length); }
async function register(email = 'owner@example.com') {
  const res = await request('/api/auth/register', { email, password, workspaceName: ' Workspace ' });
  assert.equal(res.status, 201);
  return { res, body: await res.json(), cookies: cookiesOf(res), token: messages.length ? tokenOf() : null };
}
async function login(email = 'owner@example.com') {
  const res = await request('/api/auth/login', { email, password });
  assert.equal(res.status, 200);
  return { res, body: await res.json(), cookies: cookiesOf(res) };
}

test('pending account gates, exact recovery routes, CSRF and no-store', async () => {
  const a = await register();
  assert.deepEqual(a.body.user, { id: a.body.user.id, email: 'owner@example.com', emailVerified: false, emailVerificationRequired: true });
  assert.equal(a.body.verificationEmailSent, true);
  assert.equal(a.body.workspace.name, 'Workspace');
  assert.equal(a.res.headers.get('cache-control'), 'no-store');
  assert.equal((await request('/api/auth/config')).headers.get('cache-control'), 'no-store');
  assert.deepEqual((await (await request('/api/auth/config')).json()).emailVerification, { required: true, available: true });
  assert.equal((await request('/app')).headers.get('referrer-policy'), 'no-referrer');
  for (const [path, body] of [
    ['/api/workspaces', undefined],
    [`/api/workspaces/${a.body.workspace.id}/devices`, undefined],
    [`/api/workspaces/${a.body.workspace.id}/billing/checkout`, {}],
    [`/api/workspaces/${a.body.workspace.id}/providers/twitch/connect`, {}],
    ['/api/auth/google/link/start', {}], ['/api/auth/google/unlink', {}]
  ]) {
    const res = await request(path, body, a.cookies);
    assert.equal(res.status, 403, path);
    assert.equal((await res.json()).error, 'EMAIL_VERIFICATION_REQUIRED');
  }
  assert.equal((await request('/api/auth/me', undefined, a.cookies)).status, 200);
  assert.equal((await login()).body.user.emailVerified, false);
  for (const path of ['/api/auth/resend-verification', '/api/auth/verify-email', '/api/auth/logout']) {
    assert.equal((await request(path, { token: a.token }, a.cookies, false)).status, 403);
    assert.equal((await request(path, { token: a.token })).status, 401);
  }
  assert.equal((await request('/api/auth/verify-email', undefined, a.cookies)).status, 404);
  assert.equal((await request('/api/auth/me', undefined, a.cookies)).status, 200);
  assert.equal((await request('/api/auth/logout', {}, a.cookies)).status, 200);
  assert.equal((await request('/api/auth/me', undefined, a.cookies)).status, 401);
});

test('user-bound hash-only token consumes once, revokes every session, and requires fresh login', async () => {
  const a = await register();
  const otherSession = await login();
  const b = await register('other@example.com');
  const record = db.queryOne('SELECT * FROM email_verifications WHERE user_id = ?', [a.body.user.id]);
  assert.equal(record.token_hash, crypto.createHash('sha256').update(a.token).digest('hex'));
  assert.ok(!JSON.stringify(record).includes(a.token));
  assert.ok(!JSON.stringify(a.body).includes(a.token));
  assert.ok(!JSON.stringify(db.queryAll('SELECT * FROM audit_records')).includes(a.token));
  assert.match(a.token, /^[a-f0-9]{64}$/);
  assert.equal(Date.parse(record.expires_at) - Date.parse(record.sent_at), 86_400_000);
  assert.equal(messages[0].to, a.body.user.email);
  assert.equal(new URL(messages[0].link).origin + new URL(messages[0].link).pathname, 'https://account.example.com/app');
  assert.equal((await request('/api/auth/verify-email', { token: a.token }, b.cookies)).status, 400);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', [a.body.user.id]).n, 2);
  const verified = await request('/api/auth/verify-email', { token: a.token }, a.cookies);
  assert.equal(verified.status, 200);
  assert.deepEqual(await verified.json(), { success: true });
  assert.match(verified.headers.getSetCookie().join(';'), /Max-Age=0/);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?', [a.body.user.id]).n, 0);
  assert.equal(db.queryOne('SELECT * FROM email_verifications WHERE user_id = ?', [a.body.user.id]), undefined);
  for (const cookies of [a.cookies, otherSession.cookies]) assert.equal((await request('/api/auth/me', undefined, cookies)).status, 401);
  assert.equal((await request('/api/auth/me', undefined, b.cookies)).status, 200);
  const fresh = await login();
  assert.equal(fresh.body.user.emailVerified, true);
  assert.equal(fresh.body.user.emailVerificationRequired, false);
  assert.equal((await request('/api/workspaces', undefined, fresh.cookies)).status, 200);
  assert.equal((await request('/api/auth/verify-email', { token: a.token }, fresh.cookies)).status, 400);
  const count = messages.length;
  assert.equal((await request('/api/auth/resend-verification', {}, fresh.cookies)).status, 200);
  assert.equal(messages.length, count);
});

test('malformed and expired tokens never change account or session state', async () => {
  const a = await register();
  for (const token of [null, 9, '', 'g'.repeat(64), a.token.slice(1), '0'.repeat(64), [a.token]]) {
    const res = await request('/api/auth/verify-email', { token }, a.cookies);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'EMAIL_VERIFICATION_INVALID' });
  }
  for (const expiry of ['not-a-date', new Date(Date.now() - 1).toISOString()]) {
    db.run('UPDATE email_verifications SET expires_at = ?', [expiry]);
    assert.equal((await request('/api/auth/verify-email', { token: a.token }, a.cookies)).status, 400);
  }
  assert.equal(db.queryOne('SELECT email_verified_at FROM users').email_verified_at, null);
  assert.equal((await request('/api/auth/me', undefined, a.cookies)).status, 200);
});

test('sender and production HTTPS configuration fail closed before any writes', async () => {
  for (const sender of ['', 'invalid-sender']) {
    process.env.SES_FROM_EMAIL = sender;
    const res = await request('/api/auth/register', { email: 'owner@example.com', password, workspaceName: 'Test' });
    assert.equal(res.status, 503);
    assert.deepEqual((await (await request('/api/auth/config')).json()).emailVerification, { required: true, available: false });
  }
  process.env.SES_FROM_EMAIL = 'verified@example.com';
  process.env.NODE_ENV = 'production';
  process.env.APP_BASE_URL = 'http://account.example.com';
  assert.equal((await request('/api/auth/register', { email: 'owner@example.com', password, workspaceName: 'Test' })).status, 503);
  for (const table of ['users', 'workspaces', 'memberships', 'auth_sessions', 'email_verifications', 'email_send_attempts']) {
    assert.equal(db.queryOne(`SELECT COUNT(*) AS n FROM ${table}`).n, 0);
  }
  assert.equal(messages.length, 0);
});

test('ambiguous send failure preserves recovery, sanitized output, and rotation invalidates old token', async () => {
  mailer.send = async message => { messages.push(message); throw new Error('PRIVATE_PROVIDER_ERROR credential=DO_NOT_LEAK'); };
  const a = await register();
  assert.equal(a.body.verificationEmailSent, false);
  assert.equal(a.body.message, 'VERIFICATION_EMAIL_SEND_FAILED');
  assert.doesNotMatch(JSON.stringify(a.body), /PRIVATE_PROVIDER|DO_NOT_LEAK/);
  assert.equal((await request('/api/auth/me', undefined, a.cookies)).status, 200);
  assert.equal((await request('/api/auth/resend-verification', {}, a.cookies)).status, 429);
  db.run('UPDATE email_send_attempts SET attempted_at = attempted_at - 60_001');
  process.env.SES_FROM_EMAIL = '';
  assert.equal((await request('/api/auth/resend-verification', {}, a.cookies)).status, 503);
  process.env.SES_FROM_EMAIL = 'verified@example.com';
  const fail = await request('/api/auth/resend-verification', { email: 'attacker@example.com', token: 'ignored' }, a.cookies);
  assert.equal(fail.status, 503);
  assert.deepEqual(await fail.json(), { error: 'VERIFICATION_EMAIL_SEND_FAILED', verificationEmailSent: false });
  assert.equal(messages.at(-1).to, a.body.user.email);
  const rotated = tokenOf();
  assert.notEqual(rotated, a.token);
  assert.equal((await request('/api/auth/verify-email', { token: a.token }, a.cookies)).status, 400);
  // Provider acceptance may precede timeout: retained token must remain usable.
  assert.equal((await request('/api/auth/verify-email', { token: rotated }, a.cookies)).status, 200);
});

test('durable cooldown and per-user quota survive server restart and process reconstruction', async () => {
  const a = await register();
  await new Promise(resolve => server.close(resolve));
  initDatabase();
  await start();
  assert.equal((await request('/api/auth/resend-verification', {}, a.cookies)).status, 429);
  for (let i = 0; i < 4; i++) {
    db.run('UPDATE email_send_attempts SET attempted_at = attempted_at - 60_001');
    assert.equal((await request('/api/auth/resend-verification', {}, a.cookies)).status, 200);
  }
  db.run('UPDATE email_send_attempts SET attempted_at = attempted_at - 60_001');
  assert.equal((await request('/api/auth/resend-verification', {}, a.cookies)).status, 429);
  assert.equal(messages.length, 5);
  const state = { user: db.queryOne('SELECT * FROM users'), attempts: db.queryAll('SELECT * FROM email_send_attempts') };
  // Reconstruct persisted SQL rows in another process, still exclusively :memory:.
  const script = `process.env.DATABASE_URL=':memory:'; process.env.NODE_ENV='test';
    const {db,initDatabase}=await import('./src/db.js'); initDatabase();
    const {reserveVerification}=await import('./src/email-verification.js');
    const {readFileSync}=await import('node:fs'); const state=JSON.parse(readFileSync(0,'utf8'));
    db.run('INSERT INTO users(id,email,password_hash,created_at) VALUES(?,?,?,?)',[state.user.id,state.user.email,'test',state.user.created_at]);
    for(const a of state.attempts) db.run('INSERT INTO email_send_attempts(user_id,attempted_at) VALUES(?,?)',[a.user_id,a.attempted_at]);
    try{db.transaction(()=>reserveVerification(state.user.id));process.exit(1)}catch(e){if(e.message!=='VERIFICATION_EMAIL_RATE_LIMITED')process.exit(2)};`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), input: JSON.stringify(state), encoding: 'utf8', env: { ...process.env, DATABASE_URL: ':memory:', NODE_ENV: 'test' }
  });
  assert.equal(child.status, 0, 'Reconstructed durable attempts must still deny admission');
  db.run('UPDATE email_send_attempts SET attempted_at = attempted_at - 3_600_001');
  assert.equal((await request('/api/auth/resend-verification', {}, a.cookies)).status, 200);
});

test('global rolling quota includes failed signup sends and rolls back denied registrations', async () => {
  mailer.send = async message => { messages.push(message); throw new Error('ambiguous'); };
  // One real signup reserves an attempt; remaining synthetic historical rows
  // model the exact sitewide boundary without 49 expensive password hashes.
  const a = await register();
  for (let i = 0; i < 49; i++) db.run('INSERT INTO email_send_attempts(user_id,attempted_at) VALUES(?,?)', [a.body.user.id, Date.now() - 120_000]);
  const counts = ['users', 'workspaces', 'auth_sessions', 'email_verifications'].map(table => db.queryOne(`SELECT COUNT(*) AS n FROM ${table}`).n);
  assert.equal((await request('/api/auth/register', { email: 'blocked@example.com', password, workspaceName: 'Blocked' })).status, 429);
  assert.deepEqual(['users', 'workspaces', 'auth_sessions', 'email_verifications'].map(table => db.queryOne(`SELECT COUNT(*) AS n FROM ${table}`).n), counts);
  const b = await registerLegacy('legacy@example.com');
  assert.equal((await request('/api/auth/resend-verification', {}, b.cookies)).status, 429);
  assert.equal(messages.length, 1);
});

async function registerLegacy(email) {
  const id = crypto.randomUUID(), now = new Date().toISOString(), hash = hashPassword(password);
  db.run(`INSERT INTO users(id,email,password_hash,created_at,auth_name,auth_email,auth_email_verified,auth_updated_at)
    VALUES(?,?,?,?,?,?,0,?)`, [id, email, hash, now, 'Legacy fixture', email.trim().toLowerCase(), now]);
  db.run(`INSERT INTO auth_accounts(id,account_id,provider_id,user_id,issuer,password,created_at,updated_at)
    VALUES(?,?,'credential',?,'emberstage',?,?,?)`, ['fixture_' + id, id, id, 'emberstage-v1:' + hash, now, now]);
  return login(email);
}

test('input normalization, bounded types, duplicate races, and legacy accounts stay functional', async () => {
  for (const fields of [
    { email: 1 }, { email: 'a@@example.com' }, { email: 'a b@example.com' }, { email: 'a\u0000@example.com' },
    { email: 'a'.repeat(255) + '@example.com' }, { password: {} }, { password: 'short' },
    { password: 'x'.repeat(1025) }, { workspaceName: [] }, { workspaceName: ' ' }, { workspaceName: 'x'.repeat(129) }
  ]) assert.equal((await request('/api/auth/register', { email: 'owner@example.com', password, workspaceName: 'Test', ...fields })).status, 400, JSON.stringify(fields));
  const a = await register('  OWNER@Example.COM  ');
  assert.equal(a.body.user.email, 'owner@example.com');
  assert.equal((await login(' OWNER@EXAMPLE.COM ')).body.user.email, 'owner@example.com');
  const attempts = await Promise.all([1, 2].map(() => request('/api/auth/register', { email: ' Race@Example.COM ', password, workspaceName: 'Race' })));
  assert.deepEqual(attempts.map(res => res.status).sort(), [201, 400]);
  assert.equal(db.queryOne("SELECT COUNT(*) AS n FROM users WHERE email = 'race@example.com'").n, 1);
  const legacy = await registerLegacy('Legacy@Example.COM');
  assert.equal(legacy.body.user.emailVerificationRequired, false);
  assert.equal(legacy.body.user.emailVerified, false);
  assert.equal((await login(' LEGACY@example.com ')).body.user.email, 'Legacy@Example.COM');
  const duplicate = await request('/api/auth/register', { email: 'legacy@example.com', password, workspaceName: 'Duplicate' });
  assert.equal(duplicate.status, 400);
  assert.equal(db.queryOne("SELECT COUNT(*) AS n FROM users WHERE email = 'legacy@example.com' COLLATE NOCASE").n, 1);
  assert.equal((await request('/api/workspaces', undefined, legacy.cookies)).status, 200);
  assert.equal((await request('/api/auth/me', undefined, legacy.cookies)).status, 200);
});

test('additive migration preserves a pre-verification user without claiming verification', () => {
  const script = `process.env.DATABASE_URL=':memory:'; process.env.NODE_ENV='test';
    const {db,initDatabase}=await import('./src/db.js');
    db.exec("CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,created_at TEXT NOT NULL); INSERT INTO users VALUES('old','old@example.com','old-hash','2020-01-01');");
    initDatabase(); initDatabase();
    const user=db.queryOne("SELECT * FROM users WHERE id='old'");
    if(user.email_verification_required!==0||user.email_verified_at!==null||user.password_hash!=='old-hash')process.exit(1);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', env: { ...process.env, DATABASE_URL: ':memory:', NODE_ENV: 'test' }
  });
  assert.equal(child.status, 0);
});
