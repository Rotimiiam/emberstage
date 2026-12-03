import test from 'node:test';
import assert from 'node:assert/strict';
import { installOrganizationRoutes } from '../src/organization-routes.js';

const settings = { APP_BASE_URL: 'https://runtime.invalid' };

function harness({ callResult, body = '{}', origin = 'https://runtime.invalid', admit = () => true } = {}) {
  const routes = [];
  const calls = [];
  const replies = [];
  installOrganizationRoutes({
    addRoute: (method, path, handler, roles, authRequired) => routes.push({ method, path, handler, roles, authRequired }),
    json: (res, payload, status = 200) => { replies.push({ payload, status }); return res; },
    error: (res, status) => { replies.push({ payload: null, status }); return res; },
    originOf: () => settings.APP_BASE_URL,
    originAllowed: () => origin === settings.APP_BASE_URL,
    admit,
    readBody: async () => body,
    getRuntime: () => ({ call: async (req, path, payload) => { calls.push({ path, payload }); return callResult; } }),
    settings,
  });
  const route = (method, path) => routes.find((r) => r.method === method && r.path === path);
  const req = (params = {}) => ({ headers: { origin }, params, url: '/' });
  return { routes, calls, replies, route, req };
}

const ok = (data = { success: true }) => ({ ok: true, status: 200, json: async () => data });

test('mutating organization routes are owner-only and authenticated', () => {
  const { routes } = harness();
  for (const path of ['/api/workspaces/:workspaceId/invitations',
    '/api/workspaces/:workspaceId/invitations/:invitationId/cancel',
    '/api/workspaces/:workspaceId/members/:memberId/role',
    '/api/workspaces/:workspaceId/members/:memberId/remove']) {
    const route = routes.find((r) => r.method === 'POST' && r.path === path);
    assert.deepEqual(route.roles, ['owner'], path);
    assert.equal(route.authRequired, true, path);
  }
  const accept = routes.find((r) => r.path === '/api/auth/invitations/:invitationId/accept');
  assert.equal(accept.roles, null, 'any signed-in invitee may accept');
});

test('invite forwards the workspace as the organization and never the caller role', async () => {
  const h = harness({ body: JSON.stringify({ email: 'new@example.invalid', role: 'operator', organizationId: 'w_attacker' }) });
  await h.route('POST', '/api/workspaces/:workspaceId/invitations').handler(h.req({ workspaceId: 'w_owned' }), {});
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, '/organization/invite-member');
  assert.deepEqual(h.calls[0].payload, { email: 'new@example.invalid', role: 'operator', organizationId: 'w_owned' });
});

test('listing forwards the path workspace as a query parameter', async () => {
  const h = harness({ callResult: ok([]) });
  await h.route('GET', '/api/workspaces/:workspaceId/invitations').handler(h.req({ workspaceId: 'w owned/1' }), {});
  assert.equal(h.calls[0].path, '/organization/list-invitations?organizationId=w%20owned%2F1');
  assert.equal(h.calls[0].payload, undefined, 'a GET must not send a body');
});

test('cancellation forwards only the path invitation ID and lets Better Auth bind its workspace', async () => {
  const h = harness({ body: JSON.stringify({ invitationId: 'attacker-id', organizationId: 'w_attacker' }) });
  await h.route('POST', '/api/workspaces/:workspaceId/invitations/:invitationId/cancel')
    .handler(h.req({ workspaceId: 'w_owned', invitationId: 'inv_owned' }), {});
  assert.equal(h.calls[0].path, '/organization/cancel-invitation');
  assert.deepEqual(h.calls[0].payload, { invitationId: 'inv_owned' });
});

test('member role and removal carry the workspace and member identifiers', async () => {
  const h = harness({ body: JSON.stringify({ role: 'finance' }) });
  await h.route('POST', '/api/workspaces/:workspaceId/members/:memberId/role')
    .handler(h.req({ workspaceId: 'w_owned', memberId: 'mem_1' }), {});
  assert.deepEqual(h.calls[0].payload, { memberId: 'mem_1', role: 'finance', organizationId: 'w_owned' });
  const removal = harness();
  await removal.route('POST', '/api/workspaces/:workspaceId/members/:memberId/remove')
    .handler(removal.req({ workspaceId: 'w_owned', memberId: 'mem_2' }), {});
  assert.deepEqual(removal.calls[0].payload, { memberIdOrEmail: 'mem_2', organizationId: 'w_owned' });
});

test('origin, rate limit and malformed bodies fail closed', async () => {
  const foreign = harness({ origin: 'https://attacker.invalid' });
  await foreign.route('POST', '/api/workspaces/:workspaceId/invitations')
    .handler(foreign.req({ workspaceId: 'w_owned' }), {});
  assert.deepEqual(foreign.replies.at(-1), { payload: { error: 'AUTH_REQUEST_DENIED' }, status: 403 });
  assert.equal(foreign.calls.length, 0);

  const limited = harness({ admit: () => false });
  await limited.route('POST', '/api/workspaces/:workspaceId/invitations')
    .handler(limited.req({ workspaceId: 'w_owned' }), {});
  assert.deepEqual(limited.replies.at(-1), { payload: { error: 'AUTH_RATE_LIMITED' }, status: 429 });
  assert.equal(limited.calls.length, 0);

  const malformed = harness({ body: '{not json' });
  await malformed.route('POST', '/api/workspaces/:workspaceId/invitations')
    .handler(malformed.req({ workspaceId: 'w_owned' }), {});
  assert.deepEqual(malformed.replies.at(-1), { payload: null, status: 400 });
});

test('plugin failures are mapped to a client status and a stable code', async () => {
  const conflict = harness({ callResult: { ok: false, status: 400, json: async () => ({ message: 'USER_IS_ALREADY_A_MEMBER' }) } });
  await conflict.route('POST', '/api/workspaces/:workspaceId/invitations')
    .handler(conflict.req({ workspaceId: 'w_owned' }), {});
  assert.deepEqual(conflict.replies.at(-1), { payload: { error: 'USER_IS_ALREADY_A_MEMBER' }, status: 400 });

  const outage = harness({ callResult: { ok: false, status: 500, json: async () => ({}) } });
  await outage.route('POST', '/api/workspaces/:workspaceId/invitations')
    .handler(outage.req({ workspaceId: 'w_owned' }), {});
  assert.deepEqual(outage.replies.at(-1), { payload: { error: 'ORGANIZATION_REQUEST_FAILED' }, status: 503 });
});
