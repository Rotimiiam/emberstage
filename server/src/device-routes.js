// Device pairing, credential rotation and runtime bootstrap routes. Handlers are
// unchanged; device scope still comes from each route's authKind.
import crypto from 'node:crypto';
import * as db from './db.js';
import * as cryptoUtils from './crypto-utils.js';
import { config } from './config.js';
import { getStrictWorkspaceEntitlement } from './entitlements.js';
import { stopStreamSession } from './stream-ops.js';

export function installDeviceRoutes({
  addRoute, json, readBody, rateLimit
}) {
// 10. Workspace Devices: Link-Code Generator
addRoute('POST', '/api/workspaces/:workspaceId/devices/link-code', async (req, res) => {
  try {
    const bodyText = await readBody(req);
    const { name } = JSON.parse(bodyText || '{}');

    if (!name) {
      return json(res, { error: 'Device name is required' }, 400);
    }

    // Check device pairing limits BEFORE generating code
    const devicesCount = db.queryOne(
      "SELECT COUNT(*) as count FROM devices WHERE workspace_id = ? AND status != 'revoked'",
      [req.workspaceId]
    ).count;

    const entitlement = getStrictWorkspaceEntitlement(req.workspaceId);
    if (!entitlement.canStream) {
      return json(res, { error: 'Workspace has reached its maximum paired devices limit' }, 402);
    }
    if (devicesCount >= entitlement.maxDevices) {
      return json(res, { error: 'Workspace has reached its maximum paired devices limit' }, 402);
    }

    // Link code: secure uppercase Alphanumeric
    const linkCode = cryptoUtils.generateRandomToken(4).toUpperCase();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes
    const deviceId = 'dev_' + cryptoUtils.generateRandomToken(12);

    db.run(
      `INSERT INTO devices (id, workspace_id, name, link_code, link_code_expires_at, linked_at, status, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, 'pending', ?)`,
      [deviceId, req.workspaceId, name, linkCode, expiresAt, new Date().toISOString()]
    );

    db.logAudit({
      workspaceId: req.workspaceId,
      userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
      action: 'device.link_code_generated',
      details: { deviceName: name }
    });

    return json(res, { success: true, linkCode, expiresAt });
  } catch (err) {
    return json(res, { error: 'Invalid request payload' }, 400);
  }
}, ['owner', 'operator'], true);

// 11. Workspace Devices: List Devices
addRoute('GET', '/api/workspaces/:workspaceId/devices', (req, res) => {
  const devices = db.queryAll(`SELECT id, workspace_id, name, linked_at, status, created_at,
      CASE WHEN ingest_key_hash IS NULL THEN 0 ELSE 1 END AS has_ingest_key,
      ingest_key_last4, ingest_key_rotated_at
    FROM devices WHERE workspace_id = ? ORDER BY created_at DESC`, [
    req.workspaceId
  ]);
  return json(res, { success: true, devices });
}, ['owner', 'operator'], true);

// Generate or rotate the reusable OBS ingest key. The raw key is returned once
// and only its SHA-256 hash is retained by the control plane.
addRoute('POST', '/api/workspaces/:workspaceId/devices/:deviceId/ingest-key/rotate', (req, res) => {
  const device = db.queryOne('SELECT * FROM devices WHERE id = ? AND workspace_id = ?', [
    req.params.deviceId,
    req.workspaceId
  ]);
  if (!device || device.status !== 'active') {
    return json(res, { error: 'Active device not found in workspace' }, 404);
  }

  const live = db.queryOne(
    "SELECT id FROM stream_sessions WHERE device_id = ? AND status = 'streaming' LIMIT 1",
    [device.id]
  );
  if (live) {
    return json(res, { error: 'End the active stream before rotating this device stream key.' }, 409);
  }

  const ingestServer = config.RTMP_INGEST_BASE_URL;
  if (config.IS_PROD && (!process.env.RTMP_INGEST_BASE_URL || !ingestServer.startsWith('rtmps://'))) {
    return json(res, { error: 'Managed ingest is not configured with a production RTMPS endpoint.' }, 503);
  }

  const streamKey = 'ember_' + crypto.randomBytes(24).toString('hex');
  const keyHash = crypto.createHash('sha256').update(streamKey).digest('hex');
  const rotatedAt = new Date().toISOString();
  db.run(
    'UPDATE devices SET ingest_key_hash = ?, ingest_key_last4 = ?, ingest_key_rotated_at = ? WHERE id = ?',
    [keyHash, streamKey.slice(-4), rotatedAt, device.id]
  );
  db.logAudit({
    workspaceId: req.workspaceId,
    userId: req.authContext.user.id,
    deviceId: device.id,
    action: 'device.ingest_key.rotated',
    details: { deviceId: device.id }
  });

  return json(res, { success: true, ingestServer, streamKey, rotatedAt });
}, ['owner', 'operator'], true, 'web');

// 12. Workspace Devices: Revoke Device
addRoute('POST', '/api/workspaces/:workspaceId/devices/:deviceId/revoke', async (req, res) => {
  const device = db.queryOne('SELECT * FROM devices WHERE id = ? AND workspace_id = ?', [
    req.params.deviceId,
    req.workspaceId
  ]);
  if (!device) {
    return json(res, { error: 'Device not found in workspace' }, 404);
  }

  const activeStreams = db.queryAll(
    "SELECT id FROM stream_sessions WHERE device_id = ? AND status IN ('reserved', 'streaming')",
    [device.id]
  );
  // Close authorization before asynchronous relay cleanup, preventing a new
  // admission or activation from racing revocation.
  db.transaction(() => {
    db.run("UPDATE devices SET status = 'revoked', link_code = NULL, link_code_expires_at = NULL, ingest_key_hash = NULL, ingest_key_last4 = NULL WHERE id = ?", [device.id]);
    db.run('DELETE FROM device_sessions WHERE device_id = ?', [device.id]);
    db.run('UPDATE stream_sessions SET stream_key_hash = NULL WHERE device_id = ? AND publish_capability_expires_at IS NOT NULL', [device.id]);
  });
  for (const stream of activeStreams) {
    await stopStreamSession(stream.id, req.workspaceId);
  }

  db.logAudit({
    workspaceId: req.workspaceId,
    userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
    action: 'device.revoked',
    details: { deviceId: device.id, deviceName: device.name }
  });

  return json(res, { success: true });
}, ['owner', 'operator'], true);

// 12. Device: Bootstrap & Heartbeat Runtime routes
addRoute('GET', '/api/device/bootstrap', (req, res) => {
  const workspace = db.queryOne('SELECT id, name FROM workspaces WHERE id = ?', [req.authContext.workspaceId]);
  const activeStream = db.queryOne(
    "SELECT id, status, started_at, stopped_at FROM stream_sessions WHERE device_id = ? AND status IN ('reserved', 'streaming') ORDER BY created_at DESC LIMIT 1",
    [req.authContext.device.id]
  );
  return json(res, {
    success: true,
    deviceId: req.authContext.device.id,
    workspaceId: req.authContext.workspaceId,
    device: {
      id: req.authContext.device.id,
      name: req.authContext.device.name,
      hasIngestKey: !!req.authContext.device.ingest_key_hash,
      ingestKeyLast4: req.authContext.device.ingest_key_last4 || null,
      ingestKeyRotatedAt: req.authContext.device.ingest_key_rotated_at || null
    },
    workspace,
    activeStream: activeStream || null
  });
}, ['operator'], true, 'device');

addRoute('POST', '/api/device/heartbeat', (req, res) => {
  return json(res, { success: true, status: 'alive' });
}, ['operator'], true, 'device');

// 13. Public: Pair Device
addRoute('POST', '/api/devices/pair', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  if (!rateLimit('pair:' + ip, 5, 60000)) { // 5 requests per minute
    return json(res, { error: 'Too many pairing attempts. Please try again later.' }, 429);
  }

  try {
    const bodyText = await readBody(req);
    const { link_code } = JSON.parse(bodyText);
    const normalizedLinkCode = typeof link_code === 'string'
      ? link_code.replace(/[\s-]/g, '').toUpperCase()
      : '';

    if (!normalizedLinkCode) {
      return json(res, { error: 'Missing link_code' }, 400);
    }

    let result = null;
    db.transaction(() => {
      const device = db.queryOne('SELECT * FROM devices WHERE link_code = ?', [normalizedLinkCode]);
      if (!device) {
        result = { error: 'Invalid or expired link code', status: 400 };
        return;
      }

      if (device.status !== 'pending') {
        result = { error: 'Link code has already been consumed or is invalid', status: 400 };
        return;
      }

      if (new Date(device.link_code_expires_at) < new Date()) {
        result = { error: 'Link code has expired', status: 400 };
        return;
      }

      // Verify limit again at pairing execution
      const activeCount = db.queryOne(
        "SELECT COUNT(*) as count FROM devices WHERE workspace_id = ? AND status = 'active'",
        [device.workspace_id]
      ).count;

      const entitlement = getStrictWorkspaceEntitlement(device.workspace_id);
      if (!entitlement.canStream) {
        result = { error: 'Maximum active devices limit exceeded. Please upgrade your subscription.', status: 402 };
        return;
      }
      if (activeCount >= entitlement.maxDevices) {
        result = { error: 'Maximum active devices limit exceeded. Please upgrade your subscription.', status: 402 };
        return;
      }

      const accessToken = 'da_' + cryptoUtils.generateRandomToken(32);
      const refreshToken = 'dr_' + cryptoUtils.generateRandomToken(32);
      const refreshTokenHash = cryptoUtils.hashRefreshToken(refreshToken);
      const now = new Date().toISOString();
      const sessionExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes access token
      const refreshExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days refresh token

      // Consume code and activate device with conditional state guard
      const info = db.run(
        "UPDATE devices SET status = 'active', link_code = NULL, link_code_expires_at = NULL, linked_at = ? WHERE id = ? AND status = 'pending'",
        [now, device.id]
      );

      if (info.changes === 0) {
        result = { error: 'Link code has already been consumed or is invalid', status: 400 };
        return;
      }

      const accessTokenHash = crypto.createHash('sha256').update(accessToken).digest('hex');
      db.run(
        'INSERT INTO device_sessions (id, device_id, refresh_token_hash, expires_at, refresh_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [accessTokenHash, device.id, refreshTokenHash, sessionExpiresAt, refreshExpiresAt, now]
      );

      db.logAudit({
        workspaceId: device.workspace_id,
        deviceId: device.id,
        action: 'device.paired',
        details: { deviceName: device.name }
      });

      result = {
        status: 200,
        body: {
          success: true,
          deviceId: device.id,
          accessToken,
          refreshToken,
          expiresAt: sessionExpiresAt
        }
      };
    });

    if (result.status !== 200) {
      return json(res, { error: result.error }, result.status);
    }
    return json(res, result.body, 200);
  } catch (err) {
    return json(res, { error: 'Invalid payload or error processing pair' }, 400);
  }
}, null, false);

// 14. Public: Device Refresh Token Rotation
addRoute('POST', '/api/devices/refresh', async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
  if (!rateLimit('refresh:' + ip, 20, 60000)) { // 20 requests per minute
    return json(res, { error: 'Too many refresh attempts. Please try again later.' }, 429);
  }

  try {
    const bodyText = await readBody(req);
    const { refreshToken } = JSON.parse(bodyText);

    if (!refreshToken) {
      return json(res, { error: 'Missing refreshToken' }, 400);
    }

    const incomingHash = cryptoUtils.hashRefreshToken(refreshToken);

    let result = null;
    db.transaction(() => {
      // Replay detection inside transaction
      const used = db.queryOne('SELECT * FROM used_refresh_tokens WHERE hash = ?', [incomingHash]);
      if (used) {
        db.run('DELETE FROM device_sessions WHERE device_id = ?', [used.device_id]);
        result = { error: 'Refresh token replay detected. All sessions revoked.', status: 401 };
        return;
      }

      const session = db.queryOne('SELECT * FROM device_sessions WHERE refresh_token_hash = ?', [incomingHash]);
      if (!session) {
        result = { error: 'Invalid or expired refresh token', status: 401 };
        return;
      }

      if (new Date(session.refresh_token_expires_at) < new Date()) {
        result = { error: 'Refresh token has expired', status: 401 };
        return;
      }

      const device = db.queryOne('SELECT id, workspace_id, status FROM devices WHERE id = ?', [session.device_id]);
      if (!device || device.status === 'revoked') {
        result = { error: 'Device is revoked or not found', status: 401 };
        return;
      }

      // Mark as used and delete session inside transaction
      db.run('DELETE FROM device_sessions WHERE id = ?', [session.id]);
      db.run('INSERT INTO used_refresh_tokens (hash, device_id, expires_at) VALUES (?, ?, ?)', [
        incomingHash,
        session.device_id,
        session.refresh_token_expires_at
      ]);

      const newAccessToken = 'da_' + cryptoUtils.generateRandomToken(32);
      const newAccessTokenHash = crypto.createHash('sha256').update(newAccessToken).digest('hex');
      const newRefreshToken = 'dr_' + cryptoUtils.generateRandomToken(32);
      const newRefreshTokenHash = cryptoUtils.hashRefreshToken(newRefreshToken);
      const now = new Date().toISOString();
      const sessionExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes access
      const refreshExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days refresh

      db.run(
        'INSERT INTO device_sessions (id, device_id, refresh_token_hash, expires_at, refresh_token_expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [newAccessTokenHash, device.id, newRefreshTokenHash, sessionExpiresAt, refreshExpiresAt, now]
      );

      result = {
        status: 200,
        body: {
          success: true,
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresAt: sessionExpiresAt
        }
      };
    });

    if (result.status !== 200) {
      return json(res, { error: result.error }, result.status);
    }
    return json(res, result.body, 200);
  } catch (err) {
    return json(res, { error: 'Invalid payload' }, 400);
  }
}, null, false);
}
