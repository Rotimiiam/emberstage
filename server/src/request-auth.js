// Authentication + authorization gate for matched routes. Device bearer tokens
// and web sessions are separate paths; both must end with the same authContext
// shape and the same denial markers as before.
import crypto from 'node:crypto';
import * as db from './db.js';

const PENDING_ALLOWED_PATHS = ['/api/auth/me', '/api/auth/logout', '/api/auth/resend-verification', '/api/auth/verify-email'];

function deny(res, json, message, status) {
  json(res, { error: message }, status);
  return null;
}

function bearerTokenDenied(route, res, json) {
  if (route.authKind === 'device' || route.authKind === 'both') return false;
  deny(res, json, 'Forbidden: Device bearer tokens are not allowed on this endpoint', 403);
  return true;
}

function sessionRecord(token) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  return db.queryOne('SELECT * FROM device_sessions WHERE id = ?', [tokenHash]);
}

function workspaceOwnerPendingVerification(workspaceId) {
  const owner = db.queryOne(`SELECT u.email_verification_required,u.email_verified_at FROM users u
      JOIN memberships m ON m.user_id=u.id WHERE m.workspace_id=? AND m.role='owner' LIMIT 1`, [workspaceId]);
  if (!owner) return true;
  return owner.email_verification_required === 1 && !owner.email_verified_at;
}

function deviceTenantOrRoleDenied(req, res, json, route, device) {
  if (req.workspaceId && device.workspace_id !== req.workspaceId) {
    deny(res, json, 'Forbidden: Device does not belong to this workspace', 403);
    return true;
  }
  // Devices are treated as 'operator' role equivalent for streaming tasks.
  if (route.rolesAllowed && !route.rolesAllowed.includes('operator')) {
    deny(res, json, 'Forbidden: Device credentials not authorized for this action', 403);
    return true;
  }
  return false;
}

function authenticateDevice(req, res, json, route, authHeader) {
  if (bearerTokenDenied(route, res, json)) return null;
  // Device Token Auth (Authorization: Bearer <accessToken>)
  const ds = sessionRecord(authHeader.substring(7).trim());
  if (!ds || new Date(ds.expires_at) < new Date()) {
    return deny(res, json, 'Unauthorized: Invalid or expired device token', 401);
  }

  const device = db.queryOne('SELECT * FROM devices WHERE id = ?', [ds.device_id]);
  if (!device || device.status === 'revoked') {
    return deny(res, json, 'Unauthorized: Device is revoked or not found', 401);
  }

  if (workspaceOwnerPendingVerification(device.workspace_id)) {
    return deny(res, json, 'EMAIL_VERIFICATION_REQUIRED', 403);
  }

  if (deviceTenantOrRoleDenied(req, res, json, route, device)) return null;

  req.authContext = { type: 'device', device, workspaceId: device.workspace_id, accessSessionId: ds.id };
  return req.authContext;
}

function verificationPending(user) {
  return user.email_verification_required === 1 && !user.email_verified_at;
}

function webSessionUsable(req, res, json, context) {
  const { session, user } = context;
  if (new Date(session.expires_at) <= new Date()) {
    deny(res, json, 'Unauthorized: Session expired or invalid', 401);
    return false;
  }
  const pendingPath = new URL(req.url, 'http://localhost').pathname;
  if (verificationPending(user) && !PENDING_ALLOWED_PATHS.includes(pendingPath)) {
    deny(res, json, 'EMAIL_VERIFICATION_REQUIRED', 403);
    return false;
  }
  return true;
}

function membershipRole(req, res, json, route, user) {
  if (!req.workspaceId) return { allowed: true, role: null };
  const membership = db.queryOne(
    'SELECT * FROM memberships WHERE workspace_id = ? AND user_id = ?',
    [req.workspaceId, user.id]
  );
  if (!membership) {
    deny(res, json, 'Forbidden: You do not have access to this workspace', 403);
    return { allowed: false };
  }
  if (route.rolesAllowed && !route.rolesAllowed.includes(membership.role)) {
    deny(res, json, 'Forbidden: Insufficient workspace role', 403);
    return { allowed: false };
  }
  return { allowed: true, role: membership.role };
}

function authenticateWeb(req, res, json, route) {
  // Only handleRequest's asynchronously verified Better Auth session is trusted.
  // Device/camera callbacks stay synchronous; unsigned legacy cookies are not a fallback.
  const context = req.prevalidatedWebSession;
  if (!context) return deny(res, json, 'Unauthorized: Authentication required', 401);
  if (!webSessionUsable(req, res, json, context)) return null;

  const { user, session } = context;
  const membership = membershipRole(req, res, json, route, user);
  if (!membership.allowed) return null;

  req.authContext = { type: 'web', user, role: membership.role, workspaceId: req.workspaceId, session };
  return req.authContext;
}

export function createAuthAndAuthorize({ json }) {
  return function authAndAuthorize(req, res, route) {
    if (!route.authRequired) {
      return { authenticated: true };
    }

    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
      return authenticateDevice(req, res, json, route, authHeader);
    }
    return authenticateWeb(req, res, json, route);
  };
}
