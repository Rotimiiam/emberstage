// Stream control: preflight selection, start (activation) and stop.
import * as db from './db.js';
import { getStrictWorkspaceEntitlement } from './entitlements.js';
import { stopStreamSession } from './stream-ops.js';
import { facebookCleanupPending } from './provider-data.js';
import { nangoClient } from './nango-client.js';

export function installStreamControlRoutes({ addRoute, json, readBody }) {
addRoute('POST', '/api/workspaces/:workspaceId/streams/preflight', async (req, res) => {
  try {
    const bodyText = await readBody(req);
    const { destinations } = JSON.parse(bodyText || '{"destinations":[]}');

    const workspace = db.queryOne('SELECT * FROM workspaces WHERE id = ?', [req.workspaceId]);
    
    const entitlement = getStrictWorkspaceEntitlement(req.workspaceId);
    if (!entitlement.canStream) {
      return json(res, { error: 'Payment Required: An active or trialing subscription is required for streaming.' }, 402);
    }

    if (!Array.isArray(destinations)) {
      return json(res, { eligible: false, error: 'Invalid destinations format. Must be an array.' }, 400);
    }

    const uniqueDestinations = Array.from(new Set(destinations));
    if (uniqueDestinations.length !== destinations.length) {
      return json(res, { eligible: false, error: 'Duplicate destination IDs are not allowed.' }, 400);
    }

    for (const targetId of destinations) {
      const providerTarget = db.queryOne('SELECT * FROM provider_targets WHERE id = ? AND workspace_id = ?', [targetId, req.workspaceId]);
      if (providerTarget) {
        const conn = db.queryOne('SELECT status FROM provider_connections WHERE workspace_id = ? AND provider = ?', [req.workspaceId, providerTarget.provider]);
        if (!conn || conn.status !== 'connected') {
          return json(res, { eligible: false, error: `Admission rejected: Selected destination provider ${providerTarget.provider} is disconnected. Please connect first.` }, 400);
        }
        if (!['twitch', 'youtube', 'facebook'].includes(providerTarget.provider) || !nangoClient.isConfigured()) {
          return json(res, { eligible: false, error: `${providerTarget.provider} relay setup is not available yet. Use a Custom RTMP destination.` }, 400);
        }
        if (providerTarget.provider === 'facebook' && facebookCleanupPending(req.workspaceId, providerTarget.external_id)) {
          return json(res, { error: 'Facebook live cleanup pending; retry stop before starting another broadcast' }, 409);
        }
        if (!providerTarget.selected) {
          return json(res, { eligible: false, error: `Invalid destination: Target ${targetId} is not selected` }, 400);
        }
        if (providerTarget.provider === 'youtube') {
          if (!providerTarget.selected_broadcast_id || !providerTarget.broadcast_snapshot) {
            return json(res, { eligible: false, error: 'Admission rejected: Selected YouTube destination has no broadcast selected/created.' }, 400);
          }
          let bSnap = null;
          try {
            bSnap = JSON.parse(providerTarget.broadcast_snapshot);
          } catch (e) {}
          if (!bSnap || bSnap.lifeCycleStatus === 'complete' || bSnap.lifeCycleStatus === 'completed') {
            return json(res, { eligible: false, error: 'Admission rejected: Selected YouTube broadcast is completed. Please select or create a new active broadcast.' }, 400);
          }
        }
        // Prevent two devices reserving same target concurrently
        const activeSessionWithTarget = db.queryOne(`
          SELECT s.id FROM stream_sessions s
          JOIN stream_session_destinations sd ON s.id = sd.stream_session_id
          WHERE s.workspace_id = ? AND sd.target_id = ? AND s.status IN ('reserved', 'streaming')
        `, [req.workspaceId, targetId]);
        if (activeSessionWithTarget) {
          return json(res, { eligible: false, error: 'Conflict: Target is already being reserved or streamed to by another device in this workspace.' }, 409);
        }
        continue;
      }
      const target = db.queryOne('SELECT * FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [targetId, req.workspaceId]);
      if (!target) {
        return json(res, { eligible: false, error: `Invalid destination: Target ${targetId} not found or tenant mismatch` }, 400);
      }
      if (!target.selected) {
        return json(res, { eligible: false, error: `Invalid destination: Target ${targetId} is not selected` }, 400);
      }
      // Prevent two devices reserving same target concurrently
      const activeSessionWithTarget = db.queryOne(`
        SELECT s.id FROM stream_sessions s
        JOIN stream_session_destinations sd ON s.id = sd.stream_session_id
        WHERE s.workspace_id = ? AND sd.target_id = ? AND s.status IN ('reserved', 'streaming')
      `, [req.workspaceId, targetId]);
      if (activeSessionWithTarget) {
        return json(res, { eligible: false, error: 'Conflict: Target is already being reserved or streamed to by another device in this workspace.' }, 409);
      }
    }

    if (destinations.length > entitlement.maxDestinations) {
      return json(res, {
        eligible: false,
        error: `Maximum destination limit exceeded. Current plan allows up to ${entitlement.maxDestinations} destination(s).`
      }, 400);
    }

    const activeCount = db.queryOne(
      "SELECT COUNT(*) as count FROM stream_sessions WHERE workspace_id = ? AND status IN ('reserved', 'streaming')",
      [req.workspaceId]
    ).count;

    if (activeCount >= entitlement.maxActiveBroadcasts) {
      return json(res, {
        eligible: false,
        error: `Workspace maximum concurrent streams reached (max ${entitlement.maxActiveBroadcasts}).`
      }, 400);
    }

    return json(res, {
      eligible: true,
      maxDestinations: entitlement.maxDestinations,
      currentActiveStreams: activeCount,
      stripeStatus: entitlement.subscriptionStatus
    });
  } catch (err) {
    return json(res, { error: 'Invalid preflight payload' }, 400);
  }
}, ['owner', 'operator'], true, 'both');

// OBS publishing to the reusable device ingest key now creates the stream.
// Keep this explicit tombstone so old docks fail clearly instead of minting
// one-time credentials and silently preserving the obsolete lifecycle.
addRoute('POST', '/api/workspaces/:workspaceId/streams/start', (req, res) => {
  return json(res, {
    error: 'Manual stream preparation is no longer required. Configure OBS once with this device stream key, then use Start Streaming in OBS.'
  }, 410);
}, ['owner', 'operator'], true, 'web');


// 24. Workspace Streams: Stop Stream (Updates reservation status & computes usage duration)
addRoute('POST', '/api/workspaces/:workspaceId/streams/:streamId/stop', async (req, res) => {
  const streamId = req.params.streamId;
  const result = await stopStreamSession(streamId, req.workspaceId);
  if (result.missing) return json(res, { error: 'Streaming session not found' }, 404);
  if (result.alreadyStopped) return json(res, { error: 'Streaming session is already stopped' }, 400);
  if (result.cleanupError) return json(res, { error: result.cleanupError }, 400);

  db.logAudit({
    workspaceId: req.workspaceId,
    userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
    deviceId: req.authContext.type === 'device' ? req.authContext.device.id : null,
    action: 'stream.stopped',
    details: { streamId, durationSeconds: result.durationSeconds }
  });
  return json(res, { success: true, durationSeconds: result.durationSeconds });
}, ['owner', 'operator'], true, 'both');
}
