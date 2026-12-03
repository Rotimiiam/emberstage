import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getAuthTables } from 'better-auth/db';
import { createAuthSchema } from '../src/auth-schema.js';
import { createAccountAuthOptions } from '../src/account-auth.js';

const origin = 'https://runtime.invalid';
const settings = { APP_BASE_URL: origin, AUTH_SECRET: 'synthetic-auth-only-secret-000000000000000000',
  ENCRYPTION_SECRET: 'different-synthetic-encryption-secret', IS_PROD: false };

function options() {
  return createAccountAuthOptions({ database: {}, settings });
}

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,
      has_password INTEGER DEFAULT 1,email_verification_required INTEGER NOT NULL DEFAULT 0,
      email_verified_at TEXT,created_at TEXT NOT NULL);
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE memberships(workspace_id TEXT NOT NULL REFERENCES workspaces(id),user_id TEXT NOT NULL
      REFERENCES users(id),role TEXT NOT NULL CHECK(role IN ('owner','operator','finance')),
      PRIMARY KEY(workspace_id,user_id));
    CREATE TABLE auth_sessions(id TEXT PRIMARY KEY,token TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),csrf_secret TEXT NOT NULL,expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`);
  db.prepare("INSERT INTO users (id,email,password_hash,created_at) VALUES ('u_owner','owner@example.invalid','',?)")
    .run('2024-01-01T00:00:00.000Z');
  db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES ('w_owned','Original','2024-01-02T00:00:00.000Z')").run();
  db.prepare("INSERT INTO memberships (workspace_id,user_id,role) VALUES ('w_owned','u_owner','owner')").run();
  createAuthSchema(db);
  return db;
}

test('organization plugin maps onto the existing workspace and membership tables', () => {
  const tables = getAuthTables(options());
  assert.equal(tables.organization.modelName, 'workspaces');
  assert.equal(tables.member.modelName, 'memberships');
  assert.equal(tables.invitation.modelName, 'auth_invitation');
  assert.equal(tables.member.fields.organizationId.fieldName, 'workspace_id');
  assert.equal(tables.member.fields.userId.fieldName, 'user_id');
  assert.equal(tables.member.fields.createdAt.fieldName, 'created_at');
  assert.equal(tables.invitation.fields.organizationId.fieldName, 'workspace_id');
  assert.equal(tables.invitation.fields.inviterId.fieldName, 'inviter_id');
  assert.equal(tables.session.fields.activeOrganizationId.fieldName, 'active_organization_id');
});

test('workspace roles are the application roles, not plugin defaults', () => {
  const plugin = options().plugins.find((value) => value.id === 'organization');
  assert.deepEqual(Object.keys(plugin.options.roles).sort(), ['finance', 'operator', 'owner']);
  assert.equal(plugin.options.creatorRole, 'owner');
  assert.equal(plugin.options.allowUserToCreateOrganization, false,
    'workspaces must only be created by the atomic signup transaction');
});

test('schema adds organization columns without touching existing workspace or membership values', () => {
  const db = fixture();
  const workspace = db.prepare("SELECT * FROM workspaces WHERE id='w_owned'").get();
  assert.equal(workspace.name, 'Original');
  assert.equal(workspace.created_at, '2024-01-02T00:00:00.000Z');
  assert.equal(workspace.slug, 'w_owned');
  assert.equal(workspace.logo, null);
  assert.equal(workspace.metadata, null);
  const member = db.prepare("SELECT * FROM memberships WHERE workspace_id='w_owned' AND user_id='u_owner'").get();
  assert.equal(member.role, 'owner');
  assert.equal(member.id, 'mem_w_owned_u_owner');
  assert.equal(member.created_at, '2024-01-02T00:00:00.000Z');
  db.close();
});

test('invitation table and session column are created and roles stay constrained', () => {
  const db = fixture();
  const sessionColumns = db.prepare('PRAGMA table_info(auth_sessions)').all().map((c) => c.name);
  assert.ok(sessionColumns.includes('active_organization_id'));
  const invitationColumns = db.prepare('PRAGMA table_info(auth_invitation)').all().map((c) => c.name);
  for (const column of ['id', 'workspace_id', 'email', 'role', 'status', 'expires_at', 'inviter_id', 'created_at']) {
    assert.ok(invitationColumns.includes(column), `auth_invitation.${column}`);
  }
  const insert = db.prepare(`INSERT INTO auth_invitation
    (id,workspace_id,email,role,status,expires_at,inviter_id,created_at) VALUES (?,?,?,?,?,?,?,?)`);
  assert.throws(() => insert.run('inv_1', 'w_owned', 'member@example.invalid', 'member', 'pending',
    '2027-01-01T00:00:00.000Z', 'u_owner', '2026-01-01T00:00:00.000Z'), /CHECK/);
  insert.run('inv_2', 'w_owned', 'operator@example.invalid', 'operator', 'pending',
    '2027-01-01T00:00:00.000Z', 'u_owner', '2026-01-01T00:00:00.000Z');
  assert.equal(db.prepare("SELECT role FROM auth_invitation WHERE id='inv_2'").get().role, 'operator');
  db.close();
});

test('schema creation is idempotent across repeated startups', () => {
  const db = fixture();
  createAuthSchema(db);
  createAuthSchema(db);
  const members = db.prepare('SELECT COUNT(*) AS n FROM memberships').get().n;
  const workspaces = db.prepare('SELECT COUNT(*) AS n FROM workspaces').get().n;
  assert.equal(members, 1);
  assert.equal(workspaces, 1);
  assert.equal(db.prepare("SELECT slug FROM workspaces WHERE id='w_owned'").get().slug, 'w_owned');
  db.close();
});

test('organization schema DDL and backfills roll back atomically on failure', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,
      has_password INTEGER DEFAULT 1,email_verification_required INTEGER NOT NULL DEFAULT 0,
      email_verified_at TEXT,created_at TEXT NOT NULL);
    CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE memberships(workspace_id TEXT NOT NULL REFERENCES workspaces(id),user_id TEXT NOT NULL
      REFERENCES users(id),role TEXT NOT NULL CHECK(role IN ('owner','operator','finance')),
      PRIMARY KEY(workspace_id,user_id));
    CREATE TABLE auth_sessions(id TEXT PRIMARY KEY,token TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id),csrf_secret TEXT NOT NULL,expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`);
  db.prepare("INSERT INTO users (id,email,password_hash,created_at) VALUES ('u_owner','owner@example.invalid','',?)")
    .run('2024-01-01T00:00:00.000Z');
  db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES ('w_owned','Original','2024-01-02T00:00:00.000Z')").run();
  db.prepare("INSERT INTO memberships (workspace_id,user_id,role) VALUES ('w_owned','u_owner','owner')").run();
  db.exec(`CREATE TRIGGER reject_workspace_backfill BEFORE UPDATE ON workspaces
    WHEN OLD.id='w_owned' BEGIN SELECT RAISE(ABORT, 'synthetic schema failure'); END;`);

  assert.throws(() => createAuthSchema(db), /synthetic schema failure/);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_invitation'").get(), undefined);
  assert.equal(db.prepare('PRAGMA table_info(users)').all().some((column) => column.name === 'auth_email'), false);
  assert.equal(db.prepare('PRAGMA table_info(workspaces)').all().some((column) => column.name === 'slug'), false);
  assert.equal(db.prepare('PRAGMA table_info(memberships)').all().some((column) => column.name === 'id'), false);
  assert.equal(db.prepare("SELECT name FROM workspaces WHERE id='w_owned'").get().name, 'Original');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memberships').get().n, 1);
  db.close();
});

test('organization invitation callback uses the injected mail sender', async () => {
  const sent = [];
  const plugin = createAccountAuthOptions({ database: {}, settings,
    sendEmail: async (message) => { sent.push(message); } }).plugins.find((entry) => entry.id === 'organization');
  await plugin.options.sendInvitationEmail({
    id: 'inv_synthetic', email: 'invitee@example.invalid',
    organization: { name: 'Synthetic workspace' },
    inviter: { user: { name: 'Owner', email: 'owner@example.invalid' } }
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'invitee@example.invalid');
  assert.match(sent[0].text, /#invite=inv_synthetic/);
  assert.match(sent[0].text, /Synthetic workspace/);
});
