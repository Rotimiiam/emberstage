import crypto from 'node:crypto';
import { authModels, createAuthSchema, assertAuthReady, AUTH_SCHEMA_VERSION,
  AUTH_FRAMEWORK_VERSION, LEGACY_PASSWORD_PREFIX } from './auth-schema.js';

const legacyFields = ['id', 'email', 'password_hash', 'has_password',
  'email_verification_required', 'email_verified_at', 'created_at'];
const issuers = { google: 'https://accounts.google.com', facebook: 'https://www.facebook.com', twitch: 'https://id.twitch.tv' };
const deny = marker => { throw new Error(marker); };
const quote = name => '"' + name.replaceAll('"', '""') + '"';
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const tables = connection => connection.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);

// Same canonical form as the portal, without importing configuration or an
// email SDK into the read-only database tool.
function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length > 254 || /[\s\x00-\x1f\x7f]/u.test(email) ||
    !/^[^@]+@[^@.]+(?:\.[^@.]+)+$/.test(email) ? null : email;
}

// Only original columns are included, so additive auth columns cannot hide
// a change to an existing password, flag, device, provider or business row.
// When a baseline shape is supplied, only columns that existed at collection
// time are compared: adding a column is not a change to preserved data, but
// every pre-existing column and row count must still match exactly.
function snapshot(connection, baseline) {
  const shape = baseline || tables(connection).filter(name => !name.startsWith('auth_')).map(name => ({
    name,
    columns: connection.prepare(`PRAGMA table_info(${quote(name)})`).all().map(c => c.name)
      .filter(c => name !== 'users' || !c.startsWith('auth_'))
  }));
  return shape.map(({ name, columns }) => {
    const rows = connection.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`).all();
    const encoded = rows.map(row => JSON.stringify(columns.map(c => row[c]))).sort();
    return { name, columns, digest: digest(encoded), count: rows.length };
  });
}

function collect(connection) {
  const existing = new Set(tables(connection));
  if (!existing.has('users')) deny('AUTH_MIGRATION_MISSING_USERS');
  const columns = new Set(connection.prepare('PRAGMA table_info(users)').all().map(c => c.name));
  if (!legacyFields.every(c => columns.has(c))) deny('AUTH_MIGRATION_UNSUPPORTED_SCHEMA');
  if (connection.prepare('PRAGMA integrity_check').all().some(r => Object.values(r)[0] !== 'ok') ||
      connection.prepare('PRAGMA foreign_key_check').all().length) deny('AUTH_MIGRATION_INTEGRITY_FAILED');
  const users = connection.prepare(`SELECT ${legacyFields.join(',')} FROM users ORDER BY id`).all();
  const byId = new Map(), emails = new Set(), accounts = new Map();
  for (const user of users) {
    const email = normalizeEmail(user.email);
    if (!email || !user.id || !Number.isFinite(Date.parse(user.created_at)) ||
        ![0, 1].includes(user.email_verification_required) ||
        (user.email_verified_at && !Number.isFinite(Date.parse(user.email_verified_at)))) deny('AUTH_MIGRATION_INVALID_USER');
    if (emails.has(email)) deny('AUTH_MIGRATION_EMAIL_COLLISION');
    emails.add(email); byId.set(user.id, user);
    if (user.has_password !== 0) {
      if (!/^[a-f0-9]{32}:[a-f0-9]{128}$/i.test(user.password_hash || '')) deny('AUTH_MIGRATION_INVALID_PASSWORD');
      accounts.set(`credential\0${user.id}`, { provider: 'credential', subject: user.id, userId: user.id,
        issuer: 'emberstage', password: LEGACY_PASSWORD_PREFIX + user.password_hash, createdAt: user.created_at });
    } else if (user.password_hash !== '') deny('AUTH_MIGRATION_PROVIDER_PASSWORD');
  }
  const addIdentity = (provider, subject, userId, issuer, createdAt) => {
    if (!issuers[provider] || typeof subject !== 'string' || !subject || subject.length > 255 ||
        !byId.has(userId) || !Number.isFinite(Date.parse(createdAt))) deny('AUTH_MIGRATION_INVALID_IDENTITY');
    const canonicalIssuer = provider === 'google' && issuer === 'accounts.google.com' ? issuers.google : issuer;
    if (canonicalIssuer !== issuers[provider]) deny('AUTH_MIGRATION_ISSUER_MISMATCH');
    const key = `${provider}\0${subject}`, previous = accounts.get(key);
    if (previous && previous.userId !== userId) deny('AUTH_MIGRATION_IDENTITY_COLLISION');
    if (!previous) accounts.set(key, { provider, subject, userId, issuer: canonicalIssuer, password: null, createdAt });
  };
  if (existing.has('account_identities')) for (const row of connection.prepare('SELECT * FROM account_identities ORDER BY provider,issuer,subject').all()) {
    addIdentity(row.provider, row.subject, row.user_id, row.issuer, row.created_at);
  }
  if (existing.has('google_identities')) for (const row of connection.prepare('SELECT * FROM google_identities ORDER BY google_sub').all()) {
    addIdentity('google', row.google_sub, row.user_id, issuers.google, row.created_at);
  }
  // Do not strand a historical identity by pretending an unsupported provider
  // migrated. Its support must be designed explicitly before this DB proceeds.
  if (existing.has('auth0_identities') && connection.prepare('SELECT 1 FROM auth0_identities LIMIT 1').get()) {
    deny('AUTH_MIGRATION_UNSUPPORTED_AUTH0_IDENTITY');
  }
  return { users, accounts: [...accounts.values()], preserved: snapshot(connection) };
}

function summary(data) {
  return { users: data.users.length, passwordAccounts: data.accounts.filter(a => a.provider === 'credential').length,
    socialAccounts: data.accounts.filter(a => a.provider !== 'credential').length,
    preservedTables: data.preserved.length, legacyDigest: digest(data.preserved),
    schemaVersion: AUTH_SCHEMA_VERSION, frameworkVersion: AUTH_FRAMEWORK_VERSION,
    sessionCutover: 'web-reauth' };
}

export function planAuthMigration(connection) {
  // A read transaction gives all preflight queries one snapshot, including when
  // another process is writing. No DDL, backfill or session deletion is performed.
  connection.exec('BEGIN');
  try { return summary(collect(connection)); }
  finally { connection.exec('ROLLBACK'); }
}

export function migrateAuthDatabase(connection, { acceptWebReauth = false } = {}) {
  if (!acceptWebReauth) deny('AUTH_MIGRATION_WEB_REAUTH_REQUIRED');
  connection.exec('BEGIN IMMEDIATE');
  try {
    const existing = new Set(tables(connection));
    if (existing.has('auth_migration')) {
      assertAuthReady(connection);
      connection.exec('ROLLBACK');
      return { status: 'already-migrated', schemaVersion: AUTH_SCHEMA_VERSION, frameworkVersion: AUTH_FRAMEWORK_VERSION };
    }
    if (existing.has('auth_accounts') || connection.prepare('PRAGMA table_info(users)').all().some(c => c.name.startsWith('auth_'))) {
      deny('AUTH_MIGRATION_PARTIAL_SCHEMA');
    }
    const data = collect(connection), result = summary(data), now = new Date().toISOString();
    createAuthSchema(connection);
    const updateUser = connection.prepare(`UPDATE users SET auth_name=?,auth_email=?,auth_email_verified=?,auth_updated_at=? WHERE id=?`);
    for (const user of data.users) updateUser.run(normalizeEmail(user.email).split('@')[0], normalizeEmail(user.email),
      user.email_verified_at ? 1 : 0, now, user.id);
    const insert = connection.prepare(`INSERT INTO auth_accounts(id,account_id,provider_id,user_id,issuer,password,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?)`);
    for (const account of data.accounts) {
      const id = 'baa_' + crypto.createHash('sha256').update(`${account.provider}\0${account.subject}`).digest('hex');
      insert.run(id, account.subject, account.provider, account.userId, account.issuer, account.password, account.createdAt, now);
    }
    if (digest(snapshot(connection, data.preserved)) !== result.legacyDigest || connection.prepare('PRAGMA foreign_key_check').all().length) {
      deny('AUTH_MIGRATION_PRESERVATION_FAILED');
    }
    connection.prepare(`INSERT INTO auth_migration VALUES(1,?,?,?,?,?)`).run(AUTH_SCHEMA_VERSION,
      AUTH_FRAMEWORK_VERSION, now, result.legacyDigest, 'web-reauth');
    assertAuthReady(connection);
    connection.exec('COMMIT');
    return { status: 'migrated', ...result };
  } catch (error) {
    connection.exec('ROLLBACK');
    if (/^AUTH_MIGRATION_[A-Z0-9_]+$/.test(error?.message || '')) throw error;
    deny('AUTH_MIGRATION_FAILED');
  }
}

export function initializeEmptyAuthDatabase(connection) {
  if (connection.prepare('SELECT 1 FROM users LIMIT 1').get()) deny('AUTH_MIGRATION_REQUIRED');
  return migrateAuthDatabase(connection, { acceptWebReauth: true });
}

export { authModels };
