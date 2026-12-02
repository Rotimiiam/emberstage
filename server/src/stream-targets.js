// Destination selection and custom RTMP target management.
import crypto from 'node:crypto';
import * as db from './db.js';
import * as cryptoUtils from './crypto-utils.js';
import { config } from './config.js';
import { getStrictWorkspaceEntitlement } from './entitlements.js';
import { nangoClient } from './nango-client.js';

export function installStreamTargetRoutes({ addRoute, json, readBody, readJson, runWithMutationGuard }) {
function manageDenied(req, res) {
  const entitlement = getStrictWorkspaceEntitlement(req.workspaceId);
  if (entitlement.canStream) return false;
  json(res, { error: 'Payment Required: An active subscription is required to manage destinations.' }, 402);
  return true;
}

function streamDestination(req, destinationId) {
  const customTarget = db.queryOne('SELECT id FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [destinationId, req.workspaceId]);
  if (customTarget) return { customTarget, providerTarget: null };
  const providerTarget = db.queryOne('SELECT id, provider FROM provider_targets WHERE id = ? AND workspace_id = ?', [destinationId, req.workspaceId]);
  return { customTarget: null, providerTarget };
}

function logDestinationSelection(req, destinationId, customTarget, providerTarget, selected) {
  db.logAudit({
    workspaceId: req.workspaceId,
    userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
    deviceId: req.authContext.type === 'device' ? req.authContext.device.id : null,
    action: selected ? 'stream.destination.selected' : 'stream.destination.deselected',
    details: { destinationId, type: customTarget ? 'custom' : 'provider', provider: providerTarget ? providerTarget.provider : 'custom' }
  });
}

function setDestinationSelected(req, res, selected) {
  if (manageDenied(req, res)) return;
  const destinationId = req.params.destinationId;
  const { customTarget, providerTarget } = streamDestination(req, destinationId);
  if (!customTarget && !providerTarget) {
    return json(res, { error: 'Destination not found or tenant mismatch' }, 404);
  }
  const value = selected ? 1 : 0;
  if (customTarget) {
    db.run('UPDATE custom_rtmp_targets SET selected = ? WHERE id = ?', [value, destinationId]);
  } else {
    db.run('UPDATE provider_targets SET selected = ? WHERE id = ?', [value, destinationId]);
  }
  logDestinationSelection(req, destinationId, customTarget, providerTarget, selected);
  return json(res, { success: true });
}

function setCustomTargetSelected(req, res, selected) {
  if (manageDenied(req, res)) return;
  const targetId = req.params.targetId;
  const target = db.queryOne('SELECT * FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [targetId, req.workspaceId]);
  if (!target) {
    return json(res, { error: 'Custom target not found or tenant mismatch' }, 404);
  }
  db.run('UPDATE custom_rtmp_targets SET selected = ? WHERE id = ?', [selected ? 1 : 0, targetId]);
  return json(res, { success: true });
}

function invalidTargetName(name) {
  return name !== undefined && (typeof name !== 'string' || !name.trim());
}

function streamUrlHasUnsafeParts(parsedStreamUrl) {
  const unsafeProtocol = !['rtmp:', 'rtmps:'].includes(parsedStreamUrl.protocol);
  return unsafeProtocol || Boolean(parsedStreamUrl.username) || Boolean(parsedStreamUrl.password);
}

function streamUrlError(streamUrl) {
  if (streamUrl === undefined) return null;
  let parsedStreamUrl;
  try {
    parsedStreamUrl = new URL(streamUrl);
  } catch {
    return 'Invalid RTMP destination URL';
  }
  if (streamUrlHasUnsafeParts(parsedStreamUrl)) {
    return 'Destination URL must use RTMP or RTMPS and must not contain credentials';
  }
  if (parsedStreamUrl.search || parsedStreamUrl.hash) {
    return 'Destination URL must be an RTMP application base URL without a query string or fragment';
  }
  return null;
}

function invalidStreamKey(streamKey) {
  return streamKey !== undefined && (typeof streamKey !== 'string' || !streamKey.trim());
}

function noUpdateFields(body) {
  return body.name === undefined && body.stream_url === undefined && body.stream_key === undefined;
}

function targetUpdate(body) {
  if (invalidTargetName(body.name)) return { error: 'Invalid name' };
  const urlError = streamUrlError(body.stream_url);
  if (urlError) return { error: urlError };
  if (invalidStreamKey(body.stream_key)) return { error: 'Invalid stream_key' };
  if (noUpdateFields(body)) return { error: 'No fields to update' };
  const updates = [];
  const params = [];
  if (body.name !== undefined) {
    updates.push('name = ?');
    params.push(body.name);
  }
  if (body.stream_url !== undefined) {
    updates.push('stream_url = ?');
    params.push(body.stream_url);
  }
  if (body.stream_key !== undefined) {
    updates.push('encrypted_stream_key = ?');
    params.push(cryptoUtils.encrypt(body.stream_key, config.ENCRYPTION_SECRET));
  }
  return { updates, params };
}

function targetHasActiveDestination(targetId) {
  return db.queryOne(`
      SELECT ssd.id FROM stream_session_destinations ssd
      INNER JOIN stream_sessions ss ON ssd.stream_session_id = ss.id
      WHERE ssd.target_id = ? AND ss.status IN ('reserved', 'streaming')
    `, [targetId]);
}
addRoute('GET', '/api/workspaces/:workspaceId/streams/destinations', (req, res) => {
  const customs = db.queryAll(
    'SELECT id, name, selected, created_at FROM custom_rtmp_targets WHERE workspace_id = ? ORDER BY created_at ASC',
    [req.workspaceId]
  );
  const providerTargets = db.queryAll(
    'SELECT id, provider, name, selected, created_at FROM provider_targets WHERE workspace_id = ? ORDER BY created_at ASC',
    [req.workspaceId]
  );
  const destinations = [
    ...customs.map(target => ({
      id: target.id,
      name: target.name,
      type: 'custom',
      provider: 'Custom RTMP',
      selected: !!target.selected,
      connected: true,
      ready: true,
      status: 'ready',
      detail: 'Ready to relay through Emberstage.'
    })),
    ...providerTargets.map(target => {
      const ready = ['twitch', 'youtube', 'facebook'].includes(target.provider) && nangoClient.isConfigured();
      return {
      id: target.id,
      name: target.name,
      type: 'provider',
      provider: target.provider,
      selected: !!target.selected,
      connected: true,
      ready,
      status: ready ? 'ready' : 'setup-required',
      detail: ready ? 'Ready for relay preflight through Emberstage.' : `${target.provider.charAt(0).toUpperCase() + target.provider.slice(1)} relay activation is not available yet.`
      };
    })
  ];
  return json(res, { success: true, destinations });
}, ['owner', 'operator'], true, 'both');

addRoute('POST', '/api/workspaces/:workspaceId/streams/destinations/:destinationId/select', (req, res) => {
  return setDestinationSelected(req, res, true);
}, ['owner', 'operator'], true, 'both');

addRoute('POST', '/api/workspaces/:workspaceId/streams/destinations/:destinationId/deselect', (req, res) => {
  return setDestinationSelected(req, res, false);
}, ['owner', 'operator'], true, 'both');

addRoute('GET', '/api/workspaces/:workspaceId/streams/custom-targets', (req, res) => {
  const customs = db.queryAll('SELECT id, name, stream_url, selected, created_at FROM custom_rtmp_targets WHERE workspace_id = ?', [req.workspaceId]);
  return json(res, { success: true, targets: customs });
}, ['owner', 'operator'], true, 'web');

addRoute('POST', '/api/workspaces/:workspaceId/streams/custom-targets', async (req, res) => {
  if (manageDenied(req, res)) return;
  try {
    const bodyText = await readBody(req);
    const { name, stream_url, stream_key } = JSON.parse(bodyText || '{}');
    if (!name || !stream_url || !stream_key) {
      return json(res, { error: 'Missing name, stream_url, or stream_key' }, 400);
    }
    const urlError = streamUrlError(stream_url);
    if (urlError) return json(res, { error: urlError }, 400);
    const id = 'crt_' + cryptoUtils.generateRandomToken(12);
    const encryptedKey = cryptoUtils.encrypt(stream_key, config.ENCRYPTION_SECRET);
    db.run(
      `INSERT INTO custom_rtmp_targets (id, workspace_id, name, stream_url, encrypted_stream_key, selected, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
      [id, req.workspaceId, name, stream_url, encryptedKey, new Date().toISOString()]
    );
    return json(res, { success: true, targetId: id });
  } catch (err) {
    return json(res, { error: 'Invalid custom target payload' }, 400);
  }
}, ['owner', 'operator'], true, 'web');

addRoute('PUT', '/api/workspaces/:workspaceId/streams/custom-targets/:targetId', async (req, res) => {
  return runWithMutationGuard(req.workspaceId, res, async () => {
    if (manageDenied(req, res)) return;
    const targetId = req.params.targetId;
    const target = db.queryOne('SELECT * FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [targetId, req.workspaceId]);
    if (!target) {
      return json(res, { error: 'Custom target not found or tenant mismatch' }, 404);
    }
    if (targetHasActiveDestination(targetId)) {
      return json(res, { error: 'Conflict: Destination is currently in an active or reserved streaming session.' }, 409);
    }
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return json(res, { error: 'Invalid JSON body' }, 400);
    }
    const update = targetUpdate(body);
    if (update.error) return json(res, { error: update.error }, 400);
    const params = [...update.params, targetId];
    db.run(`UPDATE custom_rtmp_targets SET ${update.updates.join(', ')} WHERE id = ?`, params);
    db.logAudit({
      workspaceId: req.workspaceId,
      userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
      action: 'custom_target.updated',
      details: { targetId }
    });
    return json(res, { success: true });
  });
}, ['owner', 'operator'], true, 'web');

addRoute('DELETE', '/api/workspaces/:workspaceId/streams/custom-targets/:targetId', (req, res) => {
  const targetId = req.params.targetId;
  const target = db.queryOne('SELECT * FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [targetId, req.workspaceId]);
  if (!target) {
    return json(res, { error: 'Custom target not found or tenant mismatch' }, 404);
  }
  db.run('DELETE FROM custom_rtmp_targets WHERE id = ?', [targetId]);
  return json(res, { success: true });
}, ['owner', 'operator'], true, 'web');

addRoute('POST', '/api/workspaces/:workspaceId/streams/custom-targets/:targetId/select', (req, res) => {
  return setCustomTargetSelected(req, res, true);
}, ['owner', 'operator'], true, 'web');

addRoute('POST', '/api/workspaces/:workspaceId/streams/custom-targets/:targetId/deselect', (req, res) => {
  return setCustomTargetSelected(req, res, false);
}, ['owner', 'operator'], true, 'web');

// 25. Workspace Streams: List Streaming Sessions
addRoute('GET', '/api/workspaces/:workspaceId/streams', (req, res) => {
  const streams = db.queryAll('SELECT * FROM streaming_sessions WHERE workspace_id = ? ORDER BY created_at DESC', [
    req.workspaceId
  ]);
  return json(res, { success: true, streams });
}, ['owner', 'operator'], true, 'web');
}
