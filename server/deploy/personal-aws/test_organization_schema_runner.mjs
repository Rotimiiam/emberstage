import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthSchema } from '../../src/auth-schema.js';
import { upgrade, proof, fingerprint, backfills, integrity, streamActivity, onlineHealth, verifyNamespaces } from './organization-schema-runner.mjs';

const legitimateActivity = `
 INSERT INTO users(id,email,password_hash,created_at,auth_name,auth_email,auth_updated_at)
   VALUES ('new-user','new@example.invalid','','2026-02-01','New','new@example.invalid','2026-02-01');
 INSERT INTO memberships(workspace_id,user_id,role,id,created_at)
   VALUES ('synthetic-w','new-user','operator','plugin-generated-member-id','2026-02-02');
 INSERT INTO auth_invitation VALUES ('new-invite','synthetic-w','new@example.invalid','operator','accepted',
   '2099','synthetic-user','2026-02-01');
 INSERT INTO auth_sessions(id,token,user_id,csrf_secret,expires_at,created_at,updated_at,active_organization_id)
   VALUES ('new-session','new-token','new-user','new-csrf','2099','2026-02-02','2026-02-02','synthetic-w');
 UPDATE auth_sessions SET active_organization_id='synthetic-w' WHERE id='synthetic-s';
 UPDATE workspaces SET slug='custom-workspace-slug',logo='synthetic-logo',metadata='{"synthetic":true}';`;

function fixture(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, password_hash TEXT, created_at TEXT);
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE memberships (workspace_id TEXT REFERENCES workspaces(id), user_id TEXT REFERENCES users(id),
      role TEXT NOT NULL, PRIMARY KEY(workspace_id,user_id));
    CREATE TABLE arbitrary_business (id INTEGER PRIMARY KEY AUTOINCREMENT, value BLOB, n REAL);
    CREATE INDEX idx_business_value ON arbitrary_business(value);
    CREATE VIEW legacy_view AS SELECT name FROM workspaces;
    CREATE TRIGGER legacy_trigger AFTER INSERT ON workspaces BEGIN SELECT 1; END;`);
  createAuthSchema(db);
  // Reconstruct the already-migrated pre-organization shape with synthetic data.
  db.exec(`DROP TABLE auth_invitation;
    DROP INDEX idx_workspaces_slug; DROP INDEX idx_memberships_id;
    ALTER TABLE workspaces DROP COLUMN slug; ALTER TABLE workspaces DROP COLUMN logo;
    ALTER TABLE workspaces DROP COLUMN metadata;
    ALTER TABLE memberships DROP COLUMN id; ALTER TABLE memberships DROP COLUMN created_at;
    ALTER TABLE auth_sessions DROP COLUMN active_organization_id;
    INSERT INTO users(id,email,password_hash,created_at,auth_name,auth_email,auth_updated_at,
      auth_two_factor_enabled) VALUES ('synthetic-user','fake@example.invalid','synthetic-secret',
      '2026-01-01','Synthetic','fake@example.invalid','2026-01-01',1);
    INSERT INTO workspaces VALUES ('synthetic-w','Synthetic','2026-01-01');
    INSERT INTO memberships VALUES ('synthetic-w','synthetic-user','owner');
    INSERT INTO arbitrary_business(value,n) VALUES (x'00ff',1.125),(NULL,NULL),(x'00ff',1.125);
    INSERT INTO auth_accounts(id,account_id,provider_id,user_id,issuer,password,created_at,updated_at)
      VALUES ('synthetic-a','synthetic-user','credential','synthetic-user','synthetic','synthetic-hash','x','x');
    INSERT INTO auth_sessions(id,token,user_id,csrf_secret,expires_at,created_at,updated_at)
      VALUES ('synthetic-s','synthetic-token','synthetic-user','synthetic-csrf','2099','x','x');
    INSERT INTO auth_two_factor(id,secret,backup_codes,user_id,verified)
      VALUES ('synthetic-2fa','synthetic-totp','synthetic-backup','synthetic-user',1);
    INSERT INTO auth_verifications VALUES ('synthetic-v','synthetic-email','synthetic-value','2099','x','x');
    INSERT INTO auth_migration VALUES (1,1,'1.7.29','x','synthetic-digest','web-reauth');`);
  return db;
}

test('exact staged full schema preserves EVERY original table/column/row and is idempotent', () => {
  const db = fixture();
  try {
    const before = proof(db), result = upgrade(db, createAuthSchema);
    assert.deepEqual(result.before, before);
    assert.deepEqual(fingerprint(db, before.tables), before.tables);
    assert.equal(result.idempotent, true); backfills(db); integrity(db);
    assert.equal(db.prepare('SELECT count(*) n FROM auth_invitation').get().n, 0);
    assert.equal(db.prepare('SELECT auth_two_factor_enabled FROM users').get().auth_two_factor_enabled, 1);
    const wire = JSON.stringify(result);
    for (const privateValue of ['synthetic-secret','synthetic-hash','synthetic-token','synthetic-totp','fake@example.invalid'])
      assert(!wire.includes(privateValue));
  } finally { db.close(); }
});

for (const [label, sql] of [
  ['arbitrary business row', "UPDATE arbitrary_business SET value=x'ff' WHERE id=1"],
  ['auth migration row', "UPDATE auth_migration SET legacy_digest='changed'"],
  ['existing 2FA challenge', "UPDATE auth_two_factor SET secret='changed'"],
  ['existing session', "DELETE FROM auth_sessions"],
  ['preexisting user field', "UPDATE users SET auth_email_verified=1"],
  ['extra column', 'ALTER TABLE users ADD COLUMN unauthorized TEXT'],
  ['extra table', 'CREATE TABLE unauthorized(id TEXT)'],
  ['extra index', 'CREATE INDEX unauthorized ON users(email)'],
  ['new invitation', "INSERT INTO auth_invitation VALUES ('i','synthetic-w','x','owner','pending','x','synthetic-user','x')"],
  ['wrong slug', "UPDATE workspaces SET slug='wrong'"],
  ['wrong membership id', "UPDATE memberships SET id='wrong'"],
  ['wrong membership timestamp', "UPDATE memberships SET created_at='wrong'"],
  ['active organization', "UPDATE auth_sessions SET active_organization_id='synthetic-w'"],
]) {
  test(`failure rolls back ALL DDL and data: ${label}`, () => {
    const db = fixture();
    try {
      const before = proof(db);
      assert.throws(() => upgrade(db, connection => { createAuthSchema(connection); connection.exec(sql); }));
      assert.deepEqual(proof(db), before);
    } finally { db.close(); }
  });
}

test('failure in second full schema invocation rolls back first invocation', () => {
  const db = fixture(); let calls = 0;
  try {
    const before = proof(db);
    assert.throws(() => upgrade(db, connection => {
      createAuthSchema(connection); if (++calls === 2) connection.exec("UPDATE users SET email='changed'");
    }));
    assert.deepEqual(proof(db), before);
  } finally { db.close(); }
});

test('partial or already-upgraded schemas cannot mint fresh rehearsal', () => {
  const db = fixture();
  try {
    createAuthSchema(db); assert.throws(() => upgrade(db, createAuthSchema));
  } finally { db.close(); }
});

test('fingerprints preserve duplicates, blobs, NULL and exact large integers', () => {
  const db = fixture();
  try {
    db.exec('CREATE TABLE precise(v INTEGER); INSERT INTO precise VALUES (9223372036854775807)');
    const before = fingerprint(db);
    db.exec('UPDATE precise SET v=9223372036854775806');
    assert.notEqual(fingerprint(db).precise.digest, before.precise.digest);
    db.exec('DELETE FROM arbitrary_business WHERE id=3');
    assert.notEqual(fingerprint(db).arbitrary_business.digest, before.arbitrary_business.digest);
  } finally { db.close(); }
});

test('schema SAVEPOINT itself is nested-transaction safe on DDL failure', () => {
  const db = fixture();
  try {
    db.exec("INSERT INTO users(id) VALUES ('collision'); INSERT INTO memberships VALUES ('synthetic-w','collision','operator')");
    const before = proof(db);
    // Inject a duplicate derived membership ID by wrapping exec only.
    const connection = {
      prepare: (...args) => db.prepare(...args),
      exec(sql) { db.exec(sql); if (sql.includes("UPDATE memberships SET id = 'mem_'")) db.exec("UPDATE memberships SET id='duplicate'"); },
    };
    db.exec('BEGIN IMMEDIATE');
    assert.throws(() => createAuthSchema(connection));
    assert.deepEqual(proof(db), before); db.exec('ROLLBACK');
  } finally { db.close(); }
});

test('CLI wire uses sorted Python-style JSON, exact source SHA, read snapshots and unchanged inode', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = mkdtempSync(join(here, 'synthetic-schema-'));
  try {
    const path = join(dir, 'synthetic.db'), db = fixture(path), before = proof(db); db.close();
    const schemaPath = resolve(here, '../../src/auth-schema.js');
    const schema_sha256 = createHash('sha256').update(readFileSync(schemaPath)).digest('hex');
    const sorted = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
    const run = (mode, request, databasePath = path, sourcePath = schemaPath) => spawnSync(process.execPath,
      [join(here, 'organization-schema-runner.mjs'), mode, databasePath, sourcePath],
      { input: sorted(request), encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    const identity = statSync(path);
    const wrong = run('migrate', { before, schema_sha256: 'f'.repeat(64) }); assert.equal(wrong.status, 1);
    const wrongBefore = structuredClone(before); wrongBefore.tables.users.digest = 'f'.repeat(64);
    assert.equal(run('migrate', { before: wrongBefore, schema_sha256 }).status, 1);
    const dbAlias = join(dir, 'db-alias'); symlinkSync(path, dbAlias);
    const codeAlias = join(dir, 'code-alias.mjs'); symlinkSync(schemaPath, codeAlias);
    assert.equal(run('migrate', { before, schema_sha256 }, dbAlias).status, 1);
    assert.equal(run('migrate', { before, schema_sha256 }, relative(process.cwd(), path)).status, 1);
    assert.equal(run('migrate', { before, schema_sha256 }, path, codeAlias).status, 1);
    assert.equal(run('migrate', { before, schema_sha256 }, path, join(dir, 'missing-source.mjs')).status, 1);
    const migrated = run('migrate', { before, schema_sha256 });
    assert.equal(migrated.status, 0, migrated.stderr);
    const result = JSON.parse(migrated.stdout);
    assert.equal(run('verify', result).status, 0);
    assert.equal(statSync(path).ino, identity.ino);
    const changed = new DatabaseSync(path); changed.exec(legitimateActivity); changed.close();
    assert.equal(run('health', { schema: result.after.schema }).status, 0);
    assert.equal(run('health', { schema: [] }).status, 1);
    const denied = run('verify', result); assert.equal(denied.status, 1);
    assert.equal(denied.stdout, ''); assert.equal(denied.stderr, 'SCHEMA_BOUNDARY_DENIED\n');
    const drift = new DatabaseSync(path); drift.exec('ALTER TABLE users ADD COLUMN unauthorized TEXT'); drift.close();
    assert.equal(run('health', { schema: result.after.schema }).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fresh stopped snapshot mismatch is rejected inside live write transaction', () => {
  const db = fixture();
  try {
    const before = proof(db);
    db.exec("UPDATE auth_accounts SET password='changed'");
    const current = proof(db);
    assert.throws(() => upgrade(db, createAuthSchema, before));
    assert.deepEqual(proof(db), current);
  } finally { db.close(); }
});

test('stream activity counts fail closed for all active statuses; no rows are returned', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE stream_sessions(id TEXT,status TEXT);
      CREATE TABLE streaming_sessions(id TEXT,status TEXT);
      CREATE TABLE stream_workers(id TEXT,status TEXT);
      CREATE TABLE stream_session_destinations(id TEXT,status TEXT);`);
    assert.deepEqual(streamActivity(db), { stream_sessions: 0, streaming_sessions: 0,
      stream_workers: 0, stream_session_destinations: 0 });
    for (const [table, states] of Object.entries({stream_sessions: ['preflight','reserved','streaming'],
      streaming_sessions: ['preflight','streaming'], stream_workers: ['running'],
      stream_session_destinations: ['pending','active']})) {
      for (const status of [...states, null, 'unknown']) {
        db.prepare(`INSERT INTO ${table} VALUES (?,?)`).run('synthetic-private-id',status);
        const counts = streamActivity(db); assert.equal(counts[table], 1);
        assert(!JSON.stringify(counts).includes('synthetic-private-id'));
        db.exec(`DELETE FROM ${table}`);
      }
    }
    db.exec(`INSERT INTO stream_sessions VALUES ('x','stopped');
      INSERT INTO streaming_sessions VALUES ('x','stopped');
      INSERT INTO stream_workers VALUES ('x','stopped'),('y','failed');
      INSERT INTO stream_session_destinations VALUES ('x','stopped'),('y','failed');`);
    assert(Object.values(streamActivity(db)).every(count => count === 0));
    db.exec('DROP TABLE streaming_sessions; DROP TABLE stream_session_destinations');
    assert(Object.values(streamActivity(db)).every(count => count === 0));
    db.exec('DROP TABLE stream_workers'); assert.throws(() => streamActivity(db));
  } finally { db.close(); }
});

test('online schema health accepts legitimate signup/invite/member/session/org writes, but not schema drift', () => {
  const db = fixture();
  try {
    const migration = upgrade(db, createAuthSchema);
    db.exec(legitimateActivity);
    const result = onlineHealth(db, migration.after.schema);
    assert.equal(result.integrity_ok, true); assert.equal(result.foreign_keys_ok, true);
    assert(!JSON.stringify(result).includes('new@example.invalid'));
    assert.notDeepEqual(proof(db), migration.after);  // Strict rollback eligibility remains different.
    assert.throws(() => backfills(db));  // Online health deliberately does not apply these cutover assertions.
    db.exec('CREATE INDEX unauthorized ON users(email)');
    assert.throws(() => onlineHealth(db, migration.after.schema));
  } finally { db.close(); }
});

test('online health rejects foreign-key and integrity failures', () => {
  const db = fixture();
  try {
    const migration = upgrade(db, createAuthSchema);
    db.exec("PRAGMA foreign_keys=OFF; INSERT INTO memberships(workspace_id,user_id,role,id,created_at) VALUES ('synthetic-w','missing-user','operator','invalid','x')");
    assert.throws(() => onlineHealth(db, migration.after.schema));
    assert.throws(() => onlineHealth({ prepare: () => ({ all: () => [{ integrity_check: 'synthetic corruption' }] }) }, migration.after.schema));
  } finally { db.close(); }
});

test('synthetic namespace proof requires new mount/pid/net, PID1 and private root/proc propagation', () => {
  const request = { host_netns: 100, host_mntns: 200, host_pidns: 300 };
  const observed = { netns: 101, mntns: 201, pidns: 301, pid: 1,
    mountinfo: '1 0 0:1 / / rw - ext4 /dev/synthetic rw\n2 1 0:2 / /proc rw - proc proc rw\n' };
  verifyNamespaces(request, observed);
  for (const [field, prior] of [['netns',100], ['mntns',200], ['pidns',300]])
    assert.throws(() => verifyNamespaces(request, { ...observed, [field]: prior }));
  assert.throws(() => verifyNamespaces(request, { ...observed, pid: 42 }));
  for (const key of ['host_netns','host_mntns','host_pidns']) {
    assert.throws(() => verifyNamespaces({ ...request, [key]: undefined }, observed));
    assert.throws(() => verifyNamespaces({ ...request, [key]: 1.5 }, observed));
  }
  for (const [path, tag] of [['/','shared:7'], ['/proc','master:8'], ['/proc','propagate_from:9']]) {
    const changed = observed.mountinfo.split('\n').map(line => line.split(' '))
      .map(fields => { if (fields[4] === path) fields.splice(6,0,tag); return fields.join(' '); }).join('\n');
    assert.throws(() => verifyNamespaces(request, { ...observed, mountinfo: changed }));
  }
  assert.throws(() => verifyNamespaces(request, { ...observed, mountinfo: observed.mountinfo.split('\n')[0] }));
  assert.throws(() => verifyNamespaces(request, { ...observed, mountinfo: observed.mountinfo.replace('- proc proc', '- ext4 proc') }));
});

test('stacked proc permits hidden inherited mounts but rejects unsafe effective topmost proc', () => {
  const request = { host_netns: 100, host_mntns: 200, host_pidns: 300 };
  const root = '1 0 0:1 / / rw - ext4 /dev/synthetic rw';
  const inherited = '30 1 0:2 / /proc rw shared:7 master:8 - proc proc rw';
  const topmost = '20 30 0:3 / /proc rw - proc proc rw';
  const observed = { netns: 101, mntns: 201, pidns: 301, pid: 1,
    mountinfo: [root,inherited,topmost].join('\n') };
  verifyNamespaces(request, observed);
  verifyNamespaces(request, { ...observed, mountinfo: [root,topmost,inherited].join('\n') });
  assert.throws(() => verifyNamespaces(request, { ...observed,
    mountinfo: [root,inherited,topmost.replace('- proc proc','- tmpfs tmpfs')].join('\n') }));
  for (const tag of ['shared:9','master:9','propagate_from:9'])
    assert.throws(() => verifyNamespaces(request, { ...observed,
      mountinfo: [root,inherited,topmost.replace('rw -','rw ' + tag + ' -')].join('\n') }));
});

test('proc mount ancestry rejects cycles and multiple effective leaves', () => {
  const request = { host_netns: 100, host_mntns: 200, host_pidns: 300 };
  const root = '1 0 0:1 / / rw - ext4 /dev/synthetic rw';
  const inherited = '30 1 0:2 / /proc rw - proc proc rw';
  const topmost = '20 30 0:3 / /proc rw - proc proc rw';
  const observed = { netns: 101, mntns: 201, pidns: 301, pid: 1 };
  assert.throws(() => verifyNamespaces(request, { ...observed,
    mountinfo: [root,inherited.replace('30 1 ','30 20 '),topmost].join('\n') }));
  assert.throws(() => verifyNamespaces(request, { ...observed,
    mountinfo: [root,inherited,topmost,'10 30 0:4 / /proc rw - proc proc rw'].join('\n') }));
  assert.throws(() => verifyNamespaces(request, { ...observed,
    mountinfo: [root,inherited,'20 1 0:3 / /proc rw - proc proc rw'].join('\n') }));
  // Parent traversal also handles an intermediate mount not itself named /proc.
  verifyNamespaces(request, { ...observed,
    mountinfo: [root,inherited,'15 30 0:5 / /intermediate rw - tmpfs tmpfs rw',
      topmost.replace('20 30 ','20 15 ')].join('\n') });
});

// Actual Linux unshare/setpriv/PID1/mount propagation and pinned Node24.22.3
// execution are explicitly deferred to the owner-controlled host rehearsal.
// These tests never invoke unshare, systemd, IMDS, SSH or any production host.
