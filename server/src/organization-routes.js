// Workspace membership and invitation routes backed by the Better Auth
// organization plugin. Every mutation keeps the parent-owned origin, CSRF,
// rate-limit, role and error gates; the plugin is only the storage/email layer.
const OWNER_ONLY = ['owner'];
const MEMBER_READ = ['owner', 'operator', 'finance'];

export function installOrganizationRoutes({
  addRoute, json, error, originOf, originAllowed, admit, readBody, getRuntime, settings
}) {
  async function forward(req, res, baPath, { method = 'POST', build } = {}) {
    if (!originOf(settings)) return error(res, 503);
    if (method === 'POST' && !originAllowed(req, true)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
    if (!admit(req)) return json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
    try {
      let payload;
      if (method === 'POST') {
        const parsed = JSON.parse(await readBody(req) || '{}');
        payload = build ? build(parsed) : parsed;
      }
      const response = await getRuntime().call(req, baPath, payload);
      if (!response.ok) {
        const failure = await response.json().catch(() => ({}));
        const code = typeof failure?.message === 'string' ? failure.message
          : typeof failure?.code === 'string' ? failure.code : 'ORGANIZATION_REQUEST_FAILED';
        return json(res, { error: code }, response.status >= 500 ? 503 : response.status);
      }
      const data = await response.json().catch(() => ({ success: true }));
      return json(res, data ?? { success: true }, response.status);
    } catch (caught) { return error(res, caught instanceof SyntaxError ? 400 : 503); }
  }

  addRoute('GET', '/api/workspaces/:workspaceId/invitations', (req, res) =>
    forward(req, res, `/organization/list-invitations?organizationId=${encodeURIComponent(req.params.workspaceId)}`,
      { method: 'GET' }), MEMBER_READ, true);

  addRoute('POST', '/api/workspaces/:workspaceId/invitations', (req, res) =>
    forward(req, res, '/organization/invite-member', {
      build: (body) => ({ email: body.email, role: body.role, organizationId: req.params.workspaceId }),
    }), OWNER_ONLY, true);

  addRoute('POST', '/api/workspaces/:workspaceId/invitations/:invitationId/cancel', (req, res) =>
    forward(req, res, '/organization/cancel-invitation', {
      build: () => ({ invitationId: req.params.invitationId }),
    }), OWNER_ONLY, true);

  addRoute('POST', '/api/auth/invitations/:invitationId/accept', (req, res) =>
    forward(req, res, '/organization/accept-invitation', {
      build: () => ({ invitationId: req.params.invitationId }),
    }), null, true);

  addRoute('POST', '/api/workspaces/:workspaceId/members/:memberId/role', (req, res) =>
    forward(req, res, '/organization/update-member-role', {
      build: (body) => ({ memberId: req.params.memberId, role: body.role, organizationId: req.params.workspaceId }),
    }), OWNER_ONLY, true);

  addRoute('POST', '/api/workspaces/:workspaceId/members/:memberId/remove', (req, res) =>
    forward(req, res, '/organization/remove-member', {
      build: () => ({ memberIdOrEmail: req.params.memberId, organizationId: req.params.workspaceId }),
    }), OWNER_ONLY, true);
}
