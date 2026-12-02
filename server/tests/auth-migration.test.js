import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { planAuthMigration, migrateAuthDatabase, initializeEmptyAuthDatabase } from '../src/auth-migration.js';
import { authModels, assertAuthReady, LEGACY_PASSWORD_PREFIX } from '../src/auth-schema.js';
import { getAuthTables } from 'better-auth/db';

const timestamp = '2024-01-01T00:00:00.000Z';
const password = 'synthetic-legacy-password';
const salt = '0123456789abcdef0123456789abcdef';
const legacyHash = salt + ':' + crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');

function fixture() {
  const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON');
  db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,
    has_password INTEGER DEFAULT 1,email_verification_required INTEGER NOT NULL DEFAULT 0,email_verified_at TEXT,created_at TEXT NOT NULL);
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE memberships(user_id TEXT REFERENCES users(id),workspace_id TEXT REFERENCES workspaces(id),role TEXT);
    CREATE TABLE devices(id TEXT PRIMARY KEY,workspace_id TEXT REFERENCES workspaces(id),ingest_key_hash TEXT);
    CREATE TABLE device_sessions(id TEXT PRIMARY KEY,device_id TEXT REFERENCES devices(id),refresh_token_hash TEXT);
    CREATE TABLE provider_connections(id TEXT PRIMARY KEY,workspace_id TEXT REFERENCES workspaces(id),encrypted_tokens TEXT);
    CREATE TABLE audit_records(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),details TEXT);
    CREATE TABLE web_sessions(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),csrf_secret TEXT,expires_at TEXT);
    CREATE TABLE google_identities(google_sub TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),email TEXT,created_at TEXT);
    CREATE TABLE account_identities(provider TEXT,issuer TEXT,subject TEXT,user_id TEXT REFERENCES users(id),created_at TEXT,
      PRIMARY KEY(provider,issuer,subject));
    CREATE TABLE auth0_identities(auth0_sub TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),email TEXT,created_at TEXT);`);
  const insert = db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)');
  insert.run('u_legacy','Legacy@Example.invalid',legacyHash,1,0,null,timestamp);
  insert.run('u_verified','verified@example.invalid',legacyHash,1,1,timestamp,timestamp);
  insert.run('u_social','social@example.invalid','',0,1,null,timestamp);
  db.exec(`INSERT INTO workspaces VALUES('w_owned','Original workspace');
    INSERT INTO memberships VALUES('u_legacy','w_owned','owner');
    INSERT INTO devices VALUES('d_original','w_owned','synthetic-ingest-hash');
    INSERT INTO device_sessions VALUES('synthetic-device-session','d_original','synthetic-refresh-hash');
    INSERT INTO provider_connections VALUES('p_original','w_owned','synthetic-existing-ciphertext');
    INSERT INTO audit_records VALUES('a_original','u_legacy','{"original":true}');
    INSERT INTO web_sessions VALUES('original-unsigned-session','u_legacy','original-csrf','2030-01-01T00:00:00.000Z');`);
  db.prepare('INSERT INTO google_identities VALUES(?,?,?,?)').run('immutable-google','u_social','old-provider-email@example.invalid',timestamp);
  db.prepare('INSERT INTO account_identities VALUES(?,?,?,?,?)').run('google','https://accounts.google.com','immutable-google','u_social',timestamp);
  db.prepare('INSERT INTO account_identities VALUES(?,?,?,?,?)').run('facebook','https://www.facebook.com','immutable-facebook','u_social',timestamp);
  return db;
}
const originalRows = db => Object.fromEntries(['users','workspaces','memberships','devices','device_sessions','provider_connections','audit_records','web_sessions','google_identities','account_identities']
  .map(name => [name, db.prepare(name === 'users' ? 'SELECT id,email,password_hash,has_password,email_verification_required,email_verified_at,created_at FROM users ORDER BY id'
    : name === 'memberships' ? 'SELECT user_id,workspace_id,role FROM memberships ORDER BY user_id,workspace_id'
    : name === 'workspaces' ? 'SELECT id,name FROM workspaces ORDER BY id'
    : `SELECT * FROM ${name}`).all()]));
const schema = db => db.prepare('SELECT name,sql FROM sqlite_master ORDER BY name').all();

test('read-only plan exposes counts/digest only and leaves all rows/schema unchanged', () => {
  const db = fixture(), before = originalRows(db), structure = schema(db);
  const plan = planAuthMigration(db);
  assert.equal(plan.users,3); assert.equal(plan.passwordAccounts,2); assert.equal(plan.socialAccounts,2);
  assert.equal(plan.sessionCutover,'web-reauth'); assert.match(plan.legacyDigest,/^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(plan).includes('Legacy@')); assert.ok(!JSON.stringify(plan).includes(legacyHash));
  assert.deepEqual(originalRows(db),before); assert.deepEqual(schema(db),structure); db.close();
});
test('additive migration preserves user IDs, every old field and business/device/provider references', () => {
  const db = fixture(), before = originalRows(db);
  assert.equal(migrateAuthDatabase(db,{acceptWebReauth:true}).status,'migrated');
  assert.deepEqual(originalRows(db),before); assertAuthReady(db);
  const legacy = db.prepare("SELECT * FROM users WHERE id='u_legacy'").get();
  assert.equal(legacy.auth_email,'legacy@example.invalid'); assert.equal(legacy.email,'Legacy@Example.invalid');
  assert.equal(legacy.auth_email_verified,0); assert.equal(legacy.email_verified_at,null); assert.equal(legacy.email_verification_required,0);
  assert.equal(db.prepare("SELECT auth_email_verified FROM users WHERE id='u_verified'").get().auth_email_verified,1);
  const accounts = db.prepare('SELECT * FROM auth_accounts').all();
  assert.equal(accounts.length,4); assert.equal(accounts.filter(a => a.provider_id==='google').length,1);
  assert.ok(accounts.filter(a => a.provider_id==='credential').every(a => a.password===LEGACY_PASSWORD_PREFIX+legacyHash));
  assert.ok(accounts.filter(a => a.provider_id!=='credential').every(a => a.password===null));
  assert.ok(accounts.every(a => a.access_token===null && a.refresh_token===null && a.id_token===null));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n,0,'old sessions are not adopted');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]); db.close();
});
test('web re-auth must be explicit before any write', () => {
  const db=fixture(), before=schema(db);
  assert.throws(()=>migrateAuthDatabase(db),/AUTH_MIGRATION_WEB_REAUTH_REQUIRED/);
  assert.deepEqual(schema(db),before); db.close();
});
test('case-fold email collision refuses the entire migration without changing schema', () => {
  const db=fixture(); db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?,?)').run('u_collision','legacy@example.invalid',legacyHash,1,0,null,timestamp);
  const before=originalRows(db), structure=schema(db);
  assert.throws(()=>migrateAuthDatabase(db,{acceptWebReauth:true}),/AUTH_MIGRATION_EMAIL_COLLISION/);
  assert.deepEqual(originalRows(db),before); assert.deepEqual(schema(db),structure); db.close();
});
test('duplicate Google issuer aliases cannot assign one immutable subject to different users', () => {
  const db=fixture(); db.prepare('INSERT INTO account_identities VALUES(?,?,?,?,?)').run('google','accounts.google.com','immutable-google','u_legacy',timestamp);
  const before=schema(db);
  assert.throws(()=>migrateAuthDatabase(db,{acceptWebReauth:true}),/AUTH_MIGRATION_IDENTITY_COLLISION/);
  assert.deepEqual(schema(db),before); db.close();
});
test('provider issuer mismatch and unsupported Auth0 identities fail before data mutation', () => {
  for(const kind of ['issuer','auth0']) {
    const db=fixture(), before=schema(db);
    if(kind==='issuer') db.prepare('INSERT INTO account_identities VALUES(?,?,?,?,?)').run('google','https://attacker.invalid','different-subject','u_social',timestamp);
    else db.prepare('INSERT INTO auth0_identities VALUES(?,?,?,?)').run('legacy-auth0','u_social','social@example.invalid',timestamp);
    assert.throws(()=>migrateAuthDatabase(db,{acceptWebReauth:true}),kind==='issuer'?/AUTH_MIGRATION_ISSUER_MISMATCH/:/AUTH_MIGRATION_UNSUPPORTED_AUTH0_IDENTITY/);
    assert.deepEqual(schema(db),before); db.close();
  }
});
test('DDL and partial user backfill roll back together after an injected SQLite failure', () => {
  const db=fixture(); db.exec("CREATE TRIGGER reject_backfill BEFORE UPDATE OF auth_email ON users WHEN NEW.id='u_verified' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_FAULT'); END;");
  const before=originalRows(db), structure=schema(db);
  assert.throws(()=>migrateAuthDatabase(db,{acceptWebReauth:true}),/AUTH_MIGRATION_FAILED/);
  assert.deepEqual(originalRows(db),before); assert.deepEqual(schema(db),structure); db.close();
});
test('token-at-rest and provider-password constraints defend against hook bypass', () => {
  const db=fixture(); migrateAuthDatabase(db,{acceptWebReauth:true});
  assert.throws(()=>db.prepare("UPDATE auth_accounts SET access_token='synthetic-forbidden' WHERE provider_id='google'").run(),/CHECK/);
  assert.throws(()=>db.prepare("UPDATE auth_accounts SET password='synthetic-forbidden' WHERE provider_id='google'").run(),/CHECK/); db.close();
});
test('completed import is not replayed and cannot silently import old-code-created drift', () => {
  const db=fixture(); migrateAuthDatabase(db,{acceptWebReauth:true}); const before=originalRows(db);
  assert.equal(migrateAuthDatabase(db,{acceptWebReauth:true}).status,'already-migrated'); assert.deepEqual(originalRows(db),before);
  db.prepare('INSERT INTO users(id,email,password_hash,has_password,email_verification_required,created_at) VALUES(?,?,?,?,?,?)').run('u_old_code','old-code@example.invalid',legacyHash,1,0,timestamp);
  assert.throws(()=>migrateAuthDatabase(db,{acceptWebReauth:true}),/AUTH_MIGRATION_REQUIRED/); db.close();
});
test('empty setup is accepted, populated legacy DB never auto-imports on startup', () => {
  const db=fixture(); assert.throws(()=>initializeEmptyAuthDatabase(db),/AUTH_MIGRATION_REQUIRED/);
  const empty=new DatabaseSync(':memory:'); empty.exec('PRAGMA foreign_keys=ON');
  for(const row of db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL").all()) empty.exec(row.sql);
  assert.equal(initializeEmptyAuthDatabase(empty).status,'migrated'); assertAuthReady(empty);
  assert.equal(empty.prepare('SELECT COUNT(*) AS n FROM users').get().n,0);
  empty.close(); db.close();
});
test('fixed schema supplies every field/reference expected by pinned Better Auth', () => {
  const db=fixture(); migrateAuthDatabase(db,{acceptWebReauth:true});
  for(const model of Object.values(getAuthTables(authModels))) {
    const columns=new Set(db.prepare(`PRAGMA table_info(${model.modelName})`).all().map(c=>c.name));
    assert.ok(columns.has('id'));
    for(const [name,field] of Object.entries(model.fields)) assert.ok(columns.has(field.fieldName||name),`${model.modelName}.${field.fieldName||name}`);
  }
  db.close();
});
