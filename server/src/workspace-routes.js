// Account/workspace routes: session posture, workspace listing and membership.
// Handlers are the original ones; ordering and gates are unchanged.
import * as db from './db.js';
import { authUser, reserveVerification, sendVerification, consumeVerification } from './email-verification.js';
import { verificationAvailable } from './ses-mailer.js';
import { accountAuthConfig, clearAccountCookies } from './account-auth.js';

export function installWorkspaceRoutes({
  addRoute, json, readBody
}) {
// 4. Auth: Me
addRoute('GET', '/api/auth/me', (req, res) => {
  const ctx = req.authContext;
  if (ctx.type !== 'web') {
    return json(res, { error: 'Web session required' }, 401);
  }
  const memberships = db.queryAll('SELECT workspace_id, role FROM memberships WHERE user_id = ?', [ctx.user.id]);
  const linkedGoogle = db.queryOne("SELECT id FROM auth_accounts WHERE user_id = ? AND provider_id='google'", [ctx.user.id]);
  return json(res, { success: true, user: authUser(ctx.user), memberships, linkedGoogleEmail: linkedGoogle ? ctx.user.email : null });
}, null, true);

// 4b. Auth: Google OIDC Configurations
addRoute('GET', '/api/auth/config', (req, res) => {
  return json(res, {
    emailVerification: { required: true, available: verificationAvailable() },
    ...accountAuthConfig(),
    auth0: { enabled: false }
  });
}, null, false);

addRoute('POST', '/api/auth/resend-verification', async (req, res) => {
  if (req.authContext.user.email_verified_at) return json(res, { success: true, verificationEmailSent: false });
  if (!verificationAvailable()) return json(res, { error: 'VERIFICATION_EMAIL_UNAVAILABLE' }, 503);
  let token;
  try {
    token = db.transaction(() => reserveVerification(req.authContext.user.id));
  } catch (error) {
    const limited = error.message === 'VERIFICATION_EMAIL_RATE_LIMITED';
    return json(res, { error: limited ? 'VERIFICATION_EMAIL_RATE_LIMITED' : 'VERIFICATION_EMAIL_UNAVAILABLE' }, limited ? 429 : 503);
  }
  if (!await sendVerification(req.authContext.user.email, token)) {
    return json(res, { error: 'VERIFICATION_EMAIL_SEND_FAILED', verificationEmailSent: false }, 503);
  }
  return json(res, { success: true, verificationEmailSent: true });
});

addRoute('POST', '/api/auth/verify-email', async (req, res) => {
  try {
    const { token } = JSON.parse(await readBody(req));
    if (!consumeVerification(req.authContext.user.id, token)) {
      return json(res, { error: 'EMAIL_VERIFICATION_INVALID' }, 400);
    }
  } catch { return json(res, { error: 'EMAIL_VERIFICATION_INVALID' }, 400); }
  res.setHeader('Set-Cookie', clearAccountCookies());
  return json(res, { success: true });
});

// 5. Workspaces: List
addRoute('GET', '/api/workspaces', (req, res) => {
  const ctx = req.authContext;
  if (ctx.type !== 'web') {
    return json(res, { error: 'Web session required' }, 401);
  }
  const workspaces = db.queryAll(
    `SELECT w.*, m.role FROM workspaces w
     INNER JOIN memberships m ON w.id = m.workspace_id
     WHERE m.user_id = ?`,
    [ctx.user.id]
  );
  return json(res, { success: true, workspaces });
}, null, true);

// 6. Workspace: Get Details
addRoute('GET', '/api/workspaces/:workspaceId', (req, res) => {
  const ctx = req.authContext;
  const workspace = db.queryOne('SELECT * FROM workspaces WHERE id = ?', [req.workspaceId]);
  return json(res, { success: true, workspace, role: ctx.role });
}, ['owner', 'operator', 'finance'], true);

// 7. Workspace: Members List
addRoute('GET', '/api/workspaces/:workspaceId/members', (req, res) => {
  const members = db.queryAll(
    `SELECT u.id, u.email, m.id AS member_id, m.role FROM users u
     INNER JOIN memberships m ON u.id = m.user_id
     WHERE m.workspace_id = ?`,
    [req.workspaceId]
  );
  return json(res, { success: true, members });
}, ['owner', 'operator', 'finance'], true);

// 8. Workspace: Add Member (Owner Only)
addRoute('POST', '/api/workspaces/:workspaceId/members', async (req, res) => {
  try {
    const bodyText = await readBody(req);
    const { email, role } = JSON.parse(bodyText);

    if (!email || !role || !['owner', 'operator', 'finance'].includes(role)) {
      return json(res, { error: 'Missing or invalid role/email' }, 400);
    }

    const targetUser = db.queryOne('SELECT id FROM users WHERE email = ?', [email]);
    if (!targetUser) {
      return json(res, { error: 'User with this email must be registered first' }, 400);
    }

    const existingMember = db.queryOne('SELECT role FROM memberships WHERE workspace_id = ? AND user_id = ?', [
      req.workspaceId,
      targetUser.id
    ]);
    if (existingMember) {
      return json(res, { error: 'User is already a member of this workspace' }, 400);
    }

    const createdAt = new Date().toISOString();
    const memberId = `mem_${req.workspaceId}_${targetUser.id}`;
    db.run('INSERT INTO memberships (workspace_id, user_id, role, id, created_at) VALUES (?, ?, ?, ?, ?)', [
      req.workspaceId,
      targetUser.id,
      role,
      memberId,
      createdAt
    ]);

    db.logAudit({
      workspaceId: req.workspaceId,
      userId: req.authContext.user.id,
      action: 'workspace.member_added',
      details: { addedUserEmail: email, role }
    });

    return json(res, { success: true });
  } catch (e) {
    return json(res, { error: 'Invalid payload' }, 400);
  }
}, ['owner'], true);

// 9. Workspace: Audits List
addRoute('GET', '/api/workspaces/:workspaceId/audits', (req, res) => {
  const audits = db.queryAll(
    'SELECT * FROM audit_records WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100',
    [req.workspaceId]
  );
  return json(res, { success: true, audits });
}, ['owner', 'operator', 'finance'], true);
}
