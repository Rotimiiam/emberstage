// Host-local hash-only schema proof. Never imports db.js, config, mail or plugins.
import { DatabaseSync, backup } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const deny = () => { throw new Error('SCHEMA_BOUNDARY_DENIED'); };
export const requireProof = value => { if (!value) deny(); };
export function verifyNamespaces(request, observed) {
  requireProof(observed.pid === 1);
  for (const [key, field] of [['host_netns','netns'], ['host_mntns','mntns'], ['host_pidns','pidns']]) {
    requireProof(Number.isSafeInteger(request[key]) && request[key] > 0);
    requireProof(Number.isSafeInteger(observed[field]) && observed[field] > 0 && observed[field] !== request[key]);
  }
  const mounts = observed.mountinfo.trim().split('\n').map(line => line.split(' '));
  const byId = new Map();
  for (const fields of mounts) {
    const id = Number(fields[0]), parent = Number(fields[1]);
    requireProof(Number.isSafeInteger(id) && id > 0 && Number.isSafeInteger(parent) && parent >= 0 && !byId.has(id));
    byId.set(id, fields);
  }
  for (const path of ['/', '/proc']) {
    const matches = mounts.filter(fields => fields[4] === path);
    // unshare --mount-proc may retain a hidden inherited proc mount. Mount IDs
    // can be reused: derive the effective overmount from parent ancestry only.
    // This launcher does not stack root mounts, so root ambiguity still denies.
    requireProof(path === '/' ? matches.length === 1 : matches.length > 0);
    let fields = matches[0];
    if (path === '/proc') {
      const procIds = new Set(matches.map(entry => Number(entry[0]))), ancestors = new Set();
      for (const entry of matches) {
        const ownId = Number(entry[0]), visited = new Set();
        let cursor = entry;
        while (cursor) {
          const id = Number(cursor[0]);
          requireProof(!visited.has(id)); visited.add(id);
          if (id !== ownId && procIds.has(id)) ancestors.add(id);
          cursor = byId.get(Number(cursor[1]));
        }
      }
      const effective = matches.filter(entry => !ancestors.has(Number(entry[0])));
      requireProof(effective.length === 1);
      fields = effective[0];
    }
    const separator = fields.indexOf('-');
    requireProof(separator >= 6 && separator + 3 < fields.length);
    requireProof(!fields.slice(6, separator).some(field => /^(shared|master|propagate_from):/.test(field)));
    if (path === '/proc') requireProof(fields[separator + 1] === 'proc');
  }
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const quote = name => '"' + name.replaceAll('"', '""') + '"';
// Type-tagged values preserve NULL, blobs, integer precision and multiplicity.
const typed = v => v === null ? ['null'] : typeof v === 'bigint' ? ['integer', String(v)]
  : v instanceof Uint8Array ? ['blob', Buffer.from(v).toString('hex')]
    : [typeof v, v];
function rows(db, sql) {
  const stmt = db.prepare(sql); stmt.setReadBigInts(true);
  return stmt.iterate();
}
export function schema(db) {
  return db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();
}
export function fingerprint(db, projection = null) {
  const tables = {};
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  for (const { name } of names) {
    if (projection && !Object.hasOwn(projection, name)) continue;
    const columns = projection ? projection[name].columns : db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(c => c.name);
    const hashes = Array.from(rows(db, `SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`),
      row => hash(columns.map(c => typed(row[c])))).sort();
    tables[name] = { columns, count: hashes.length, digest: hash(hashes) };
  }
  return tables;
}
export function integrity(db) {
  requireProof(JSON.stringify(db.prepare('PRAGMA integrity_check').all()) === '[{"integrity_check":"ok"}]');
  requireProof(db.prepare('PRAGMA foreign_key_check').all().length === 0);
}
export function streamActivity(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  requireProof(tables.has('stream_sessions') && tables.has('stream_workers'));
  const terminal = {
    stream_sessions: ['stopped'], streaming_sessions: ['stopped'],
    stream_workers: ['stopped','failed'], stream_session_destinations: ['stopped','failed'],
  };
  const counts = {};
  for (const [table, statuses] of Object.entries(terminal)) {
    // Includes preflight/reserved/streaming sessions, running workers, and
    // pending/active destinations. NULL/unknown status also fails closed.
    counts[table] = tables.has(table) ? db.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}
      WHERE status IS NULL OR status NOT IN (${statuses.map(() => '?').join(',')})`).get(...statuses).count : 0;
  }
  return counts;
}
export const DELTA = `
CREATE TABLE auth_invitation (
 id TEXT PRIMARY KEY,
 workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
 email TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('owner', 'operator', 'finance')),
 status TEXT NOT NULL DEFAULT 'pending',
 expires_at TEXT NOT NULL,
 inviter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL
);
CREATE INDEX idx_auth_invitation_workspace ON auth_invitation(workspace_id);
CREATE INDEX idx_auth_invitation_email ON auth_invitation(email);
ALTER TABLE workspaces ADD COLUMN slug TEXT;
ALTER TABLE workspaces ADD COLUMN logo TEXT;
ALTER TABLE workspaces ADD COLUMN metadata TEXT;
ALTER TABLE memberships ADD COLUMN id TEXT;
ALTER TABLE memberships ADD COLUMN created_at TEXT;
CREATE UNIQUE INDEX idx_workspaces_slug ON workspaces(slug);
CREATE UNIQUE INDEX idx_memberships_id ON memberships(id);
ALTER TABLE auth_sessions ADD COLUMN active_organization_id TEXT;`;
const normalize = sql => sql === null ? null : sql.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').trim();
const normalized = objects => objects.map(o => ({ ...o, sql: normalize(o.sql) }));
export function expectedSchema(before) {
  const expected = new DatabaseSync(':memory:');
  try {
    // Reconstruct schema only, never copy or serialize original data.
    for (const object of before.filter(o => o.type === 'table' && o.name !== 'sqlite_sequence')) {
      requireProof(object.sql); expected.exec(object.sql);
    }
    for (const object of before.filter(o => o.type !== 'table' && o.sql)) expected.exec(object.sql);
    expected.exec(DELTA);
    return normalized(schema(expected));
  } finally { expected.close(); }
}
export function backfills(db) {
  const failures = [
    'SELECT 1 FROM workspaces WHERE slug IS NOT id OR logo IS NOT NULL OR metadata IS NOT NULL LIMIT 1',
    "SELECT 1 FROM memberships WHERE id IS NOT ('mem_' || workspace_id || '_' || user_id) OR created_at IS NOT (SELECT created_at FROM workspaces WHERE workspaces.id=memberships.workspace_id) LIMIT 1",
    'SELECT 1 FROM auth_sessions WHERE active_organization_id IS NOT NULL LIMIT 1',
    'SELECT 1 FROM auth_invitation LIMIT 1',
  ];
  for (const sql of failures) requireProof(!db.prepare(sql).get());
}
export function proof(db) {
  integrity(db);
  return { schema: normalized(schema(db)), tables: fingerprint(db) };
}
export function onlineHealth(db, expected) {
  integrity(db);
  const actual = normalized(schema(db));
  requireProof(canonical(actual) === canonical(expected));
  return { schema: actual, integrity_ok: true, foreign_keys_ok: true };
}
export function upgrade(db, createAuthSchema, expectedBefore = null) {
  db.exec('BEGIN IMMEDIATE');
  try {
    integrity(db);
    const before = proof(db);
    if (expectedBefore) requireProof(canonical(before) === canonical(expectedBefore));
    // Only an already-migrated Better Auth base is admissible.
    for (const name of ['users', 'workspaces', 'memberships', 'auth_sessions', 'auth_accounts', 'auth_migration', 'auth_two_factor', 'auth_verifications'])
      requireProof(Object.hasOwn(before.tables, name));
    requireProof(!Object.hasOwn(before.tables, 'auth_invitation'));
    for (const [table, additions] of Object.entries({ workspaces: ['slug','logo','metadata'], memberships: ['id','created_at'], auth_sessions: ['active_organization_id'] }))
      requireProof(additions.every(c => !before.tables[table].columns.includes(c)));
    const expected = expectedSchema(schema(db));
    createAuthSchema(db);
    requireProof(JSON.stringify(normalized(schema(db))) === JSON.stringify(expected));
    requireProof(JSON.stringify(fingerprint(db, before.tables)) === JSON.stringify(before.tables));
    backfills(db); integrity(db);
    const once = proof(db);
    createAuthSchema(db);
    requireProof(JSON.stringify(proof(db)) === JSON.stringify(once));
    db.exec('COMMIT');
    return { before, after: once, projection: before.tables, idempotent: true };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function main() {
  const [mode, dbPath, schemaPath] = process.argv.slice(2);
  requireProof(['rehearse','migrate','inspect','verify','compatibility','backup','activity','health'].includes(mode));
  requireProof(dbPath && realpathSync(dbPath) === dbPath && statSync(dbPath).isFile());
  const request = JSON.parse(readFileSync(0, 'utf8'));
  // Clean process environment supplied by controller, no network namespace route.
  if (request.host) {
    requireProof(process.version === 'v24.22.3' && process.getuid() === request.uid && process.getgid() === request.gid);
    verifyNamespaces(request, { pid: process.pid,
      netns: statSync('/proc/self/ns/net').ino, mntns: statSync('/proc/self/ns/mnt').ino,
      pidns: statSync('/proc/self/ns/pid').ino, mountinfo: readFileSync('/proc/self/mountinfo', 'utf8') });
    const interfaces = readFileSync('/proc/net/dev', 'utf8').split('\n').filter(line => line.includes(':'))
      .map(line => line.split(':')[0].trim());
    requireProof(interfaces.length === 1 && interfaces[0] === 'lo');
    requireProof(readFileSync('/proc/net/route', 'utf8').trim().split('\n').length <= 1);
    // Linux may include unreachable IPv6 default routes even before lo is raised.
    requireProof(readFileSync('/proc/net/ipv6_route', 'utf8').trim().split('\n')
      .every(line => !line || line.trim().split(/\s+/).at(-1) === 'lo'));
    requireProof(!Object.keys(process.env).some(k => /SECRET|TOKEN|AWS_|NANGO|SENTRY|AUTH_/.test(k)));
  }
  let createAuthSchema;
  if (['rehearse','migrate','compatibility'].includes(mode)) {
    requireProof(schemaPath && realpathSync(schemaPath) === schemaPath);
    requireProof(createHash('sha256').update(readFileSync(schemaPath)).digest('hex') === request.schema_sha256);
    ({ createAuthSchema } = await import(pathToFileURL(schemaPath).href));
  }
  const identity = statSync(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: ['inspect','verify','backup','activity','health'].includes(mode) });
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    let result;
    if (mode === 'health') {
      // Online traffic may legitimately add/update rows after startup. Only
      // integrity/FKs/schema are health gates; strict data proof is for cutover
      // and conservative pre-start rollback eligibility, never online liveness.
      db.exec('BEGIN');
      try { result = onlineHealth(db, request.schema); } finally { db.exec('ROLLBACK'); }
    } else if (mode === 'activity') {
      db.exec('BEGIN');
      try { integrity(db); result = streamActivity(db); } finally { db.exec('ROLLBACK'); }
    } else if (mode === 'backup') {
      const target = request.destination;
      requireProof(typeof target === 'string' && isAbsolute(target) && !existsSync(target));
      requireProof(realpathSync(dirname(target)) === dirname(target));
      const directory = statSync(dirname(target));
      requireProof(directory.isDirectory() && directory.uid === process.getuid() && directory.gid === process.getgid()
        && (directory.mode & 0o777) === 0o700);
      await backup(db, target, { rate: 256 });
      chmodSync(target, 0o600);
      const copy = new DatabaseSync(target, { readOnly: true });
      try { integrity(copy); } finally { copy.close(); }
      result = { backup_sha256: createHash('sha256').update(readFileSync(target)).digest('hex') };
    } else if (['rehearse','migrate'].includes(mode)) {
      result = upgrade(db, createAuthSchema, request.before);
    } else if (mode === 'compatibility') {
      const before = proof(db);
      db.exec('BEGIN IMMEDIATE');
      try { createAuthSchema(db); requireProof(JSON.stringify(proof(db)) === JSON.stringify(before)); }
      finally { db.exec('ROLLBACK'); }
      result = before;
    } else {
      db.exec('BEGIN');
      try {
        result = proof(db);
        if (mode === 'verify') {
          requireProof(canonical(result) === canonical(request.after));
          requireProof(canonical(fingerprint(db, request.projection)) === canonical(request.projection));
          backfills(db);
        }
      } finally { db.exec('ROLLBACK'); }
    }
    const end = statSync(dbPath);
    requireProof(identity.dev === end.dev && identity.ino === end.ino);
    process.stdout.write(JSON.stringify(result));
  } finally { db.close(); }
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) {
  main().catch(() => { process.stderr.write('SCHEMA_BOUNDARY_DENIED\n'); process.exitCode = 1; });
}
