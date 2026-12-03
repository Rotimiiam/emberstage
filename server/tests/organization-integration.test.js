import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';

async function freeLoopbackPort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const port = await freeLoopbackPort();
const baseUrl = `http://127.0.0.1:${port}`;
Object.assign(process.env, {
  NODE_ENV: 'test', DATABASE_URL: ':memory:', APP_BASE_URL: baseUrl,
  ENCRYPTION_SECRET: 'organization-integration-encryption-secret-32-bytes',
  AUTH_SECRET: 'organization-integration-auth-secret-distinct-32-bytes',
  SES_FROM_EMAIL: 'verified@example.invalid', FAKE_WORKERS: 'true', AUTH_HIBP_ENABLED: 'false',
});

const [{ handleRequest }, { initDatabase, db, queryOne }, { mailer }, { registerVerified },
  { createAccountAuthRuntime }, { config }] = await Promise.all([
  import('../src/server.js'), import('../src/db.js'), import('../src/ses-mailer.js'),
  import('./verification-fixture.js'), import('../src/account-auth.js'), import('../src/config.js')
]);

const outbox = [];
const fixtureSend = mailer.send;
mailer.send = async (message) => { outbox.push(message); return fixtureSend(message); };
initDatabase();

let server;
test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(handleRequest);
    server.listen(port, '127.0.0.1', resolve);
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

function parseCookies(headers) {
  const result = {};
  for (const value of headers.getSetCookie()) {
    const pair = value.split(';', 1)[0];
    const index = pair.indexOf('=');
    if (index > 0) result[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return result;
}

function sessionHeaders(cookies) {
  return { Origin: baseUrl, Cookie: Object.entries(cookies).map(([key, value]) => `${key}=${value}`).join('; '),
    'Content-Type': 'application/json', 'X-CSRF-Token': cookies._csrf };
}

async function register(email, workspaceName) {
  const response = await registerVerified(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword123!', workspaceName })
  });
  assert.equal(response.status, 201);
  return { body: await response.json(), cookies: parseCookies(response.headers) };
}

async function requestJson(path, { method = 'GET', cookies, body } = {}) {
  const headers = cookies ? sessionHeaders(cookies) : {};
  if (method === 'POST' && !cookies) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

test('real organization plugin invite/accept, role, tenant, mailer and last-owner flows', async () => {
  const owner = await register('org-owner@example.invalid', 'Organization owner');
  const workspaceId = owner.body.workspace.id;
  const ownerMember = db.queryOne('SELECT id FROM memberships WHERE workspace_id=? AND user_id=?',
    [workspaceId, owner.body.user.id]);
  assert.equal(ownerMember.id, `mem_${workspaceId}_${owner.body.user.id}`);

  const outsider = await register('org-outsider@example.invalid', 'Unrelated workspace');
  const crossWorkspace = await requestJson(`/api/workspaces/${workspaceId}/members`, { cookies: outsider.cookies });
  assert.equal(crossWorkspace.status, 403);

  const legacyAdd = await requestJson(`/api/workspaces/${workspaceId}/members`, {
    method: 'POST', cookies: owner.cookies,
    body: { email: outsider.body.user.email, role: 'finance' }
  });
  assert.equal(legacyAdd.status, 200);
  const directlyAdded = queryOne('SELECT id,created_at FROM memberships WHERE workspace_id=? AND user_id=?',
    [workspaceId, outsider.body.user.id]);
  assert.equal(directlyAdded.id, `mem_${workspaceId}_${outsider.body.user.id}`);
  assert.ok(directlyAdded.created_at);

  const inviteeEmail = 'org-invitee@example.invalid';
  outbox.length = 0;
  const invite = await requestJson(`/api/workspaces/${workspaceId}/invitations`, {
    method: 'POST', cookies: owner.cookies, body: { email: inviteeEmail, role: 'operator' }
  });
  assert.equal(invite.status, 200);
  const mail = outbox.find((entry) => entry.to === inviteeEmail && entry.text?.includes('#invite='));
  assert.ok(mail, 'the Better Auth plugin invokes the injected mailer');
  const invitationId = /#invite=([A-Za-z0-9_-]+)/.exec(mail.text)?.[1];
  assert.equal(invite.body.id, invitationId);
  assert.equal(invite.body.organizationId, workspaceId);

  const wrongAccept = await requestJson(`/api/auth/invitations/${encodeURIComponent(invitationId)}/accept`, {
    method: 'POST', cookies: outsider.cookies, body: {}
  });
  assert.equal(wrongAccept.status, 403, 'an account with the wrong verified email cannot accept');

  const invitee = await register(inviteeEmail, 'Invitee workspace');
  const accept = await requestJson(`/api/auth/invitations/${encodeURIComponent(invitationId)}/accept`, {
    method: 'POST', cookies: invitee.cookies, body: {}
  });
  assert.equal(accept.status, 200);

  const members = await requestJson(`/api/workspaces/${workspaceId}/members`, { cookies: owner.cookies });
  assert.equal(members.status, 200);
  const inviteeMember = members.body.members.find((member) => member.email === inviteeEmail);
  assert.equal(inviteeMember.role, 'operator');
  assert.ok(inviteeMember.member_id);
  const storedInviteeMember = queryOne('SELECT id,created_at FROM memberships WHERE workspace_id=? AND user_id=?',
    [workspaceId, invitee.body.user.id]);
  assert.equal(storedInviteeMember.id, inviteeMember.member_id);
  assert.ok(storedInviteeMember.created_at);

  const updateRole = await requestJson(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(inviteeMember.member_id)}/role`, {
    method: 'POST', cookies: owner.cookies, body: { role: 'finance' }
  });
  assert.equal(updateRole.status, 200);
  const financeInvite = await requestJson(`/api/workspaces/${workspaceId}/invitations`, {
    method: 'POST', cookies: invitee.cookies, body: { email: 'blocked@example.invalid', role: 'operator' }
  });
  assert.equal(financeInvite.status, 403, 'finance cannot invite members');

  const ownerRole = await requestJson(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(ownerMember.id)}/role`, {
    method: 'POST', cookies: owner.cookies, body: { role: 'operator' }
  });
  assert.equal(ownerRole.status, 400, 'the sole owner cannot demote themselves');
  const removeOwner = await requestJson(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(ownerMember.id)}/remove`, {
    method: 'POST', cookies: owner.cookies, body: {}
  });
  assert.equal(removeOwner.status, 400, 'the sole owner cannot remove themselves');

  const removeInvitee = await requestJson(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(inviteeMember.member_id)}/remove`, {
    method: 'POST', cookies: owner.cookies, body: {}
  });
  assert.equal(removeInvitee.status, 200);
  assert.equal(db.queryOne('SELECT COUNT(*) AS n FROM memberships WHERE workspace_id=? AND user_id=?',
    [workspaceId, invitee.body.user.id]).n, 0);

  const cancellationInvite = await requestJson(`/api/workspaces/${workspaceId}/invitations`, {
    method: 'POST', cookies: owner.cookies,
    body: { email: 'org-cancel@example.invalid', role: 'finance' }
  });
  assert.equal(cancellationInvite.status, 200);
  const pluginRuntime = createAccountAuthRuntime({ database: db, filename: ':memory:', settings: config });
  try {
    const cancelled = await pluginRuntime.call({
      url: `${baseUrl}/api/auth`, method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json',
        cookie: Object.entries(owner.cookies).map(([key, value]) => `${key}=${value}`).join('; '),
        'x-csrf-token': owner.cookies._csrf },
    }, '/organization/cancel-invitation', { invitationId: cancellationInvite.body.id });
    assert.equal(cancelled.status, 200);
    assert.equal(queryOne('SELECT status FROM auth_invitation WHERE id=?', [cancellationInvite.body.id]).status, 'canceled');
  } finally { await pluginRuntime.authDatabase.close(); }
});
