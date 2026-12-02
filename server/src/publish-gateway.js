// nginx-rtmp gateway callbacks: publish authorization, publish_done cleanup and
// the device-safe status polls. Payload parsing and the loopback check are shared
// by both callbacks; status markers are unchanged.
import crypto from 'node:crypto';
import * as db from './db.js';
import { getStrictWorkspaceEntitlement } from './entitlements.js';
import { reapExpiredStreamReservations, serializeStreamOperation, stopStreamSession, streamActivationTimers } from './stream-ops.js';
import { enrichDestinations, facebookCleanupPending } from './provider-data.js';
import {
  activePublishDevice, hasPublishPayment, findDeviceForIngestKey, reservePublishedStream, activatePublishedStream
} from './stream-publish.js';

const INGEST_LOOPBACK_ADDRESSES = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];

function ingestFromLoopback(req) {
  const remoteAddress = req.socket?.remoteAddress || '';
  return INGEST_LOOPBACK_ADDRESSES.includes(remoteAddress);
}

function parseIngestPayload(bodyText) {
  if (bodyText.startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyText);
      return { key: parsed.name || parsed.key || parsed.streamKey || '', clientId: parsed.clientid || parsed.clientId || '' };
    } catch (e) {
      return { key: '', clientId: '' };
    }
  }
  const params = new URLSearchParams(bodyText);
  return { key: params.get('name') || params.get('key') || params.get('streamKey') || '', clientId: params.get('clientid') || '' };
}

function ingestPayloadInvalid(payload) {
  if (typeof payload.key !== 'string') return true;
  return Boolean(payload.clientId) && !['string', 'number'].includes(typeof payload.clientId);
}

// Shared nginx-rtmp callback parsing: loopback only, then key/clientid extraction.
async function readIngestCallback(req, readBody) {
  if (!ingestFromLoopback(req)) return { error: 'Forbidden: Ingest callback must originate on loopback', status: 403 };
  const payload = parseIngestPayload((await readBody(req)).trim());
  if (ingestPayloadInvalid(payload)) return { error: 'PUBLISH_INVALID_PAYLOAD', status: 400 };
  const clientId = String(payload.clientId);
  if (!payload.key) return { error: 'Missing stream key (name)', status: 400 };
  return { key: payload.key, clientId };
}

function capabilityExpired(session) {
  return !Number.isFinite(Date.parse(session.publish_capability_expires_at)) ||
    Date.parse(session.publish_capability_expires_at) <= Date.now();
}

function expireReservedCapability(session) {
  const now = new Date().toISOString();
  db.run("UPDATE stream_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [now, session.id]);
  db.run("UPDATE streaming_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [now, session.id]);
  db.run("UPDATE stream_session_destinations SET status = 'stopped' WHERE stream_session_id = ? AND status = 'pending'", [session.id]);
  return { error: 'PUBLISH_EXPIRED', status: 401 };
}

function paidOrContinuing(session, entitlement) {
  const continuing = session.status === 'streaming' && session.started_at && entitlement.subscriptionStatus !== 'suspended' &&
    Date.parse(session.expires_at) > Date.now();
  return (entitlement.canStream && hasPublishPayment(session.workspace_id, entitlement.paidUntil)) || Boolean(continuing);
}

function claimSessionIdentity(session, clientId) {
  if (!session || !activePublishDevice({ id: session.device_id, workspace_id: session.workspace_id })) {
    return { error: 'PUBLISH_UNAUTHORIZED', status: 401 };
  }
  if (session.status === 'reserved' && capabilityExpired(session)) return expireReservedCapability(session);
  if (!clientId) return { error: 'PUBLISH_CLIENT_REQUIRED', status: 400 };
  if (session.publisher_identity && session.publisher_identity !== clientId) return { error: 'PUBLISH_CLIENT_CONFLICT', status: 409 };
  const entitlement = getStrictWorkspaceEntitlement(session.workspace_id);
  if (!paidOrContinuing(session, entitlement)) return { error: 'ADMISSION_PAYMENT_REQUIRED', status: 402 };
  if (!Number.isFinite(Date.parse(session.expires_at)) || Date.parse(session.expires_at) <= Date.now()) {
    return { error: 'PUBLISH_EXPIRED', status: 401 };
  }
  const first = !session.publisher_identity;
  if (first) db.run('UPDATE stream_sessions SET publisher_identity = ? WHERE id = ?', [clientId, session.id]);
  return { session, existing: !first };
}

async function claimPublishCapability(key, clientId) {
  if (!/^ep_[a-f0-9]{64}$/.test(key)) return { error: 'PUBLISH_UNAUTHORIZED', status: 401 };
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  const match = db.queryOne("SELECT * FROM stream_sessions WHERE stream_key_hash = ? AND publish_capability_expires_at IS NOT NULL AND status IN ('reserved', 'streaming')", [hash]);
  if (!match) return { error: 'PUBLISH_UNAUTHORIZED', status: 401 };
  return serializeStreamOperation('device:' + match.device_id, () => {
    reapExpiredStreamReservations(match.workspace_id);
    return db.transaction(() => {
      const session = db.queryOne("SELECT * FROM stream_sessions WHERE id = ? AND stream_key_hash = ? AND status IN ('reserved', 'streaming')", [match.id, hash]);
      return claimSessionIdentity(session, clientId);
    });
  });
}

// NGINX-RTMP on_publish: authorize the reusable key, snapshot destinations and
// create the live session. NGINX authorizes publishing only for 2xx responses.
function scheduleStreamActivation(session, key) {
  // Authorize first, then start pull relays after NGINX has accepted the publisher.
  const timer = setTimeout(() => {
    streamActivationTimers.delete(timer);
    serializeStreamOperation(session.id, () => activatePublishedStream(session, key)).catch(() => {
      const now = new Date().toISOString();
      db.run("UPDATE stream_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [now, session.id]);
      db.run("UPDATE streaming_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [now, session.id]);
    });
  }, 250);
  streamActivationTimers.add(timer);
  if (typeof timer.unref === 'function') timer.unref();
}

async function resolvePublishReservation(key, clientId) {
  if (key.startsWith('ep_')) return claimPublishCapability(key, clientId);
  const device = findDeviceForIngestKey(key);
  if (!device) return { error: 'PUBLISH_UNAUTHORIZED', status: 401 };
  return serializeStreamOperation('device:' + device.id, () => reservePublishedStream(device, clientId));
}

function findSessionForKey(key, hash) {
  const matched = db.queryOne("SELECT * FROM stream_sessions WHERE stream_key_hash = ? AND status IN ('reserved', 'streaming') ORDER BY created_at DESC LIMIT 1", [hash]);
  if (!matched) return null;
  // Idempotency: a non-matching capability/key shape is not an error for a done callback.
  if (key.startsWith('ep_') !== Boolean(matched.publish_capability_expires_at)) return null;
  return matched;
}

function doneCallbackIgnored(session, clientId) {
  if (session.publish_capability_expires_at && (!clientId || clientId !== session.publisher_identity)) {
    return 'Done callback ignored';
  }
  // NGINX clientid stale publish_done: a different clientid means a stale connection.
  if (clientId && session.publisher_identity && String(clientId) !== String(session.publisher_identity)) {
    return 'Stale done callback ignored (clientid mismatch)';
  }
  if (!clientId && session.publisher_identity) {
    return 'Done callback ignored because clientid is missing but session has a recorded publisher identity';
  }
  return null;
}

export function installPublishGatewayRoutes({ addRoute, json, readBody }) {
  addRoute('GET', '/api/workspaces/:workspaceId/streams/:streamId/status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    reapExpiredStreamReservations(req.workspaceId);
    const stream = db.queryOne('SELECT id, status, expires_at, started_at, stopped_at FROM stream_sessions WHERE id = ? AND workspace_id = ?', [req.params.streamId, req.workspaceId]);
    if (!stream) return json(res, { error: 'Streaming session not found' }, 404);
    const destinations = db.queryAll('SELECT target_id, target_type, status, error_message, broadcast_snapshot FROM stream_session_destinations WHERE stream_session_id = ?', [stream.id]);
    const safeDestinations = await enrichDestinations(req.workspaceId, stream.id, destinations);
    return json(res, { success: true, stream, destinations: safeDestinations });
  }, ['owner', 'operator'], true, 'both');

  addRoute('GET', '/api/device/stream-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.authContext?.type !== 'device' || req.authContext.device?.status !== 'active') {
      return json(res, { error: 'ACCOUNT_UNAUTHORIZED' }, 401);
    }
    let stream = db.queryOne(
      "SELECT id, status, started_at, stopped_at FROM stream_sessions WHERE device_id = ? AND status IN ('reserved', 'streaming') ORDER BY created_at DESC LIMIT 1",
      [req.authContext.device.id]
    );
    if (!stream && facebookCleanupPending(req.authContext.device.workspace_id)) {
      stream = db.queryOne(`SELECT s.id, s.status, s.started_at, s.stopped_at FROM stream_sessions s
        WHERE s.device_id = ? AND EXISTS (SELECT 1 FROM stream_session_destinations d WHERE d.stream_session_id = s.id AND d.status = 'failed' AND d.broadcast_snapshot IS NOT NULL)
        ORDER BY s.created_at DESC LIMIT 1`, [req.authContext.device.id]);
    }
    if (!stream) return json(res, { success: true, stream: null, destinations: [] });
    const destinations = db.queryAll(
      'SELECT target_id, target_type, status, error_message, broadcast_snapshot FROM stream_session_destinations WHERE stream_session_id = ?',
      [stream.id]
    );
    const workspaceId = req.workspaceId || req.authContext.device?.workspace_id;
    const safeDestinations = await enrichDestinations(workspaceId, stream.id, destinations);
    return json(res, { success: true, stream, destinations: safeDestinations });
  }, ['operator'], true, 'device');

  addRoute('POST', '/api/streams/publish', async (req, res) => {
    try {
      const callback = await readIngestCallback(req, readBody);
      if (callback.error) return json(res, { error: callback.error }, callback.status);

      const reserved = await resolvePublishReservation(callback.key, callback.clientId);
      if (reserved.error) return json(res, { error: reserved.error }, reserved.status);
      const session = reserved.session;

      if (!reserved.existing) scheduleStreamActivation(session, callback.key);

      return json(res, {
        success: true,
        message: reserved.existing ? 'Publish already active' : 'Publish authorized',
        streamId: session.id
      }, 200);
    } catch (err) {
      return json(res, { error: 'PUBLISH_AUTHORIZATION_FAILED' }, 500);
    }
  }, null, false, 'both');

  // NGINX-RTMP on_publish_done: stop relays/revoke the session when OBS disconnects.
  addRoute('POST', '/api/streams/publish_done', async (req, res) => {
    try {
      const callback = await readIngestCallback(req, readBody);
      if (callback.error) return json(res, { error: callback.error }, callback.status);
      const { key, clientId } = callback;

      const hash = crypto.createHash('sha256').update(key).digest('hex');
      const matched = findSessionForKey(key, hash);
      if (!matched) {
        return json(res, { success: true, message: 'Done callback ignored for invalid key' }, 200);
      }

      const responseData = await serializeStreamOperation('device:' + matched.device_id, async () => {
        const session = db.queryOne(
          "SELECT * FROM stream_sessions WHERE device_id = ? AND status IN ('reserved', 'streaming') AND stream_key_hash = ? ORDER BY created_at DESC LIMIT 1",
          [matched.device_id, hash]
        );
        if (!session) return { success: true, message: 'No active session for device' };
        const ignored = doneCallbackIgnored(session, clientId);
        if (ignored) return { success: true, message: ignored };

        const result = await stopStreamSession(session.id, session.workspace_id);
        return {
          success: true,
          message: result.alreadyStopped ? 'Session already stopped' : 'Session stopped and workers terminated'
        };
      });

      return json(res, responseData, 200);
    } catch (err) {
      return json(res, { error: 'PUBLISH_DONE_FAILED' }, 500);
    }
  }, null, false, 'both');
}
