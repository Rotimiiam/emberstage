// Publish admission and nginx-rtmp callbacks: reusable ingest keys, reservation,
// activation and the gateway publish/publish_done handshakes.
import crypto from 'node:crypto';
import * as db from './db.js';
import * as cryptoUtils from './crypto-utils.js';
import { config } from './config.js';
import { getStrictWorkspaceEntitlement, getWorkspaceEntitlement, paystackMode } from './entitlements.js';
import { reapExpiredStreamReservations, serializeStreamOperation } from './stream-ops.js';
import { facebookCleanupPending } from './provider-data.js';
import { nangoClient } from './nango-client.js';
import { workerManager, createFacebookSnapshot } from './worker-manager.js';
import { inflightWorkspaceMutations } from './http-kit.js';
import { streamPreview } from './stream-preview.js';

function publishCapabilityValid(latest, streamKey) {
  if (!latest.publish_capability_expires_at) return true;
  const capabilityEnd = Date.parse(latest.publish_capability_expires_at);
  const sessionEnd = Date.parse(latest.expires_at);
  return Number.isFinite(capabilityEnd) && Number.isFinite(sessionEnd) &&
    latest.stream_key_hash === crypto.createHash('sha256').update(streamKey).digest('hex') &&
    Boolean(latest.publisher_identity);
}

function activationExpired(latest, now) {
  return (latest.expires_at && new Date(latest.expires_at) <= now) ||
    (latest.publish_capability_expires_at && new Date(latest.publish_capability_expires_at) <= now);
}

// A reservation is not an already-live broadcast. Expiry grace must not be
// usable to start a new relay after the paid period has ended.
function activationAllowed(session, latest, entitlement, streamKey) {
  const now = new Date();
  const device = db.queryOne("SELECT status FROM devices WHERE id = ?", [session.device_id]);
  const base = device?.status === 'active' && entitlement.canStream && !activationExpired(latest, now) &&
    publishCapabilityValid(latest, streamKey);
  if (!base) return false;
  if (!latest.publish_capability_expires_at) return true;
  return hasPublishPayment(session.workspace_id, entitlement.paidUntil);
}

function markSessionStopped(streamId) {
  const nowStr = new Date().toISOString();
  db.run("UPDATE stream_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [nowStr, streamId]);
  db.run("UPDATE streaming_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [nowStr, streamId]);
}

// Claim activation synchronously so duplicate NGINX callbacks cannot spawn duplicate relays.
function claimActivation(session, latest, startedAt) {
  return db.transaction(() => {
    const result = db.run("UPDATE stream_sessions SET status = 'streaming', started_at = ? WHERE id = ? AND status = 'reserved'", [startedAt, session.id]);
    if (!Number(result.changes)) return false;
    db.run("UPDATE streaming_sessions SET status = 'streaming', started_at = ? WHERE id = ?", [startedAt, session.id]);
    if (latest.publish_capability_expires_at) countPublishedSession(session.workspace_id, startedAt);
    return true;
  });
}

function admittedBroadcastId(destination) {
  if (!destination.broadcast_snapshot) return null;
  try {
    return JSON.parse(destination.broadcast_snapshot)?.id ?? null;
  } catch (e) {
    return null;
  }
}

async function enableYoutubeAutoStart(session, target, broadcastId) {
  if (!broadcastId) {
    throw new Error('No broadcast has been selected for this YouTube channel');
  }
  await nangoClient.updateYoutubeBroadcast(session.workspace_id, target.external_id, broadcastId, {
    enableAutoStart: true
  });
}

async function resolveAdmittedDestination(session, target, broadcastId) {
  const fbMetadata = target.provider === 'facebook' ? { title: target.draft_title || '', description: target.draft_description || '' } : {};
  const resolved = await nangoClient.resolveDestination(session.workspace_id, target.provider, target.external_id, broadcastId, fbMetadata);
  if (target.provider === 'youtube') await enableYoutubeAutoStart(session, target, broadcastId);
  return resolved;
}

function persistFacebookSnapshot(session, destination, target, resolved) {
  const snapshotJson = JSON.stringify(createFacebookSnapshot(session, destination, target.external_id, resolved.liveVideoId, resolved.connectionId));
  db.run(
    "UPDATE stream_session_destinations SET broadcast_snapshot = ? WHERE id = ?",
    [snapshotJson, destination.id]
  );
  destination.broadcast_snapshot = snapshotJson;
  return { liveVideoId: resolved.liveVideoId, connectionId: resolved.connectionId };
}

function assertTargetApproved(target) {
  if (!target || target.selected !== 1) throw new Error('Provider target is no longer approved');
}

function assertProviderConnected(session, target) {
  const conn = db.queryOne('SELECT status FROM provider_connections WHERE workspace_id = ? AND provider = ?', [session.workspace_id, target.provider]);
  if (!conn || conn.status !== 'connected') {
    throw new Error(`Admission rejected: Provider ${target.provider} is disconnected.`);
  }
}

function assertAdmittedBroadcast(target, destination, broadcastId) {
  if (target.provider === 'youtube' && !broadcastId) {
    throw new Error('The admitted YouTube broadcast snapshot is missing');
  }
  if (target.provider === 'facebook' && destination.broadcast_snapshot) throw new Error('Facebook activation already has a broadcast snapshot');
}

// Validate the exact admitted broadcast and binding before changing its settings.
async function prepareProviderTarget(session, destination, target) {
  assertTargetApproved(target);
  assertProviderConnected(session, target);
  const broadcastId = admittedBroadcastId(destination);
  assertAdmittedBroadcast(target, destination, broadcastId);
  const resolved = await resolveAdmittedDestination(session, target, broadcastId);
  const created = target.provider === 'facebook'
    ? persistFacebookSnapshot(session, destination, target, resolved)
    : { liveVideoId: null, connectionId: null };

  return {
    target: { ...target, resolved_stream_url: resolved.streamUrl, resolved_stream_key: resolved.streamKey },
    created
  };
}

// Returns true when the destination is already marked failed and must not be
// overwritten by the generic relay error.
// Parsing can fail after Meta creates the object. Save its identity before retrying end.
function storeFailedFacebookSnapshot(session, destination, fbPageId, fbLiveVideoId, connectionId) {
  if (destination.broadcast_snapshot) return;
  const snapshot = createFacebookSnapshot(session, destination, fbPageId, fbLiveVideoId, connectionId);
  destination.broadcast_snapshot = JSON.stringify(snapshot);
  db.run('UPDATE stream_session_destinations SET broadcast_snapshot = ? WHERE id = ?', [destination.broadcast_snapshot, destination.id]);
}

async function markFacebookCleanupPending({ session, destination, target, created, err }) {
  const fbPageId = target?.provider === 'facebook' ? target.external_id : null;
  const fbLiveVideoId = created.liveVideoId || (fbPageId && err.liveVideoId);
  if (!fbLiveVideoId || !fbPageId) return false;
  try {
    storeFailedFacebookSnapshot(session, destination, fbPageId, fbLiveVideoId, created.connectionId || err.connectionId);
    await workerManager.cleanupFacebookDestination(session, destination);
    return false;
  } catch {
    db.run("UPDATE stream_session_destinations SET status = 'failed', error_message = 'Facebook live cleanup pending; retry stop' WHERE id = ?", [destination.id]);
    return true;
  }
}

async function handleActivationFailure({ session, destination, target, created, err, publishCapabilityExpiresAt }) {
  if (await markFacebookCleanupPending({ session, destination, target, created, err })) return;
  const relayError = publishCapabilityExpiresAt ? 'RELAY_START_FAILED'
    : target?.provider === 'facebook' ? 'Facebook relay could not start'
    : err.message || 'Relay could not start';
  db.run("UPDATE stream_session_destinations SET status = 'failed', error_message = ? WHERE id = ?", [relayError, destination.id]);
}

async function startDestinationRelay(session, destination, streamKey, localIngestUrl) {
  let target = destination.target_type === 'custom'
    ? db.queryOne('SELECT * FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [destination.target_id, session.workspace_id])
    : db.queryOne('SELECT * FROM provider_targets WHERE id = ? AND workspace_id = ?', [destination.target_id, session.workspace_id]);
  const created = { liveVideoId: null, connectionId: null };
  try {
    if (destination.target_type !== 'custom') {
      const prepared = await prepareProviderTarget(session, destination, target);
      target = prepared.target;
      Object.assign(created, prepared.created);
    }
    await workerManager.startWorker(session.id, destination.target_id, destination.target_type, target, localIngestUrl, streamKey);
    db.run("UPDATE stream_session_destinations SET error_message = NULL WHERE id = ?", [destination.id]);
    return true;
  } catch (err) {
    await handleActivationFailure({ session, destination, target, created, err, publishCapabilityExpiresAt: session.publishCapabilityExpiresAt });
    return false;
  }
}

export async function activateDestinations(session, latest, streamKey) {
  const destinations = db.queryAll('SELECT * FROM stream_session_destinations WHERE stream_session_id = ?', [session.id]);
  const localIngestUrl = config.CONTRIBUTION_INGEST_URL || 'rtmp://localhost/live';
  const publishCapabilityExpiresAt = latest.publish_capability_expires_at;
  let activatedCount = 0;

  for (const destination of destinations) {
    const activated = await startDestinationRelay(
      { ...session, publishCapabilityExpiresAt }, destination, streamKey, localIngestUrl
    );
    if (activated) activatedCount++;
  }
  return activatedCount;
}

function sessionAwaitingActivation(latest) {
  return Boolean(latest) && latest.status !== 'stopped' && latest.status !== 'streaming';
}

export async function activatePublishedStream(session, streamKey) {
  const latest = db.queryOne('SELECT * FROM stream_sessions WHERE id = ?', [session.id]);
  if (!sessionAwaitingActivation(latest)) return;

  const entitlement = getStrictWorkspaceEntitlement(session.workspace_id);
  if (!activationAllowed(session, latest, entitlement, streamKey)) {
    markSessionStopped(session.id);
    return;
  }

  const startedAt = new Date().toISOString();
  if (!claimActivation(session, latest, startedAt)) return;

  // Capture the admitted source, not a provider watch URL or publication claim.
  // Preview is best-effort and must never prevent destination activation.
  try { streamPreview.remember({ sessionId: session.id, workspaceId: session.workspace_id, sourceName: streamKey }); }
  catch { /* private monitor unavailable; original relay behavior continues */ }

  const activated = await activateDestinations(session, latest, streamKey);
  if (activated === 0) {
    markSessionStopped(session.id);
    await streamPreview.forget(session.id).catch(() => {});
  }
}

export function findDeviceForIngestKey(streamKey) {
  if (typeof streamKey !== 'string' || streamKey.startsWith('ep_')) return null;
  const computedHash = crypto.createHash('sha256').update(streamKey).digest('hex');
  const device = db.queryOne(
    "SELECT * FROM devices WHERE ingest_key_hash = ? AND status = 'active'",
    [computedHash]
  );
  const expectedHash = device?.ingest_key_hash || computedHash;
  const matches = crypto.timingSafeEqual(Buffer.from(computedHash), Buffer.from(expectedHash));
  return device && matches ? device : null;
}

function continuingLiveSession(existing, entitlement) {
  return existing.status === 'streaming' && !!existing.started_at &&
    entitlement.subscriptionStatus !== 'suspended' && Date.parse(entitlement.paidUntil) <= Date.now() &&
    Number.isFinite(Date.parse(existing.expires_at)) && Date.parse(existing.expires_at) > Date.now();
}

function extendExpiryForPaidWorkspace(existing, entitlement) {
  if (!entitlement.canStream) return;
  if (Date.parse(existing.expires_at) > Date.now()) return;
  existing.expires_at = new Date(Date.parse(entitlement.paidUntil) + 2 * 3600000).toISOString();
  db.run('UPDATE stream_sessions SET expires_at = ? WHERE id = ?', [existing.expires_at, existing.id]);
}

function differentPublisher(existing, clientId) {
  if (!clientId || !existing.publisher_identity) return false;
  return String(existing.publisher_identity) !== String(clientId);
}

function existingSessionConflict(existing, device, clientId, admission) {
  if (admission || existing.publish_capability_expires_at) {
    return { error: 'ADMISSION_ALREADY_OPEN', status: 409, streamId: existing.id };
  }
  if (differentPublisher(existing, clientId)) {
    return { error: 'Conflict: A concurrent streaming session is already active with a different client ID.', status: 409 };
  }
  const entitlement = getWorkspaceEntitlement(device.workspace_id);
  extendExpiryForPaidWorkspace(existing, entitlement);
  if (!entitlement.canStream && !continuingLiveSession(existing, entitlement)) {
    return { error: 'Payment Required: An unexpired paid subscription is required to start streaming.', status: 402 };
  }
  return { session: existing, existing: true };
}

function youtubeSelectionUsable(target) {
  if (!target.selected_broadcast_id || !target.broadcast_snapshot) return false;
  let bSnap = null;
  try {
    bSnap = JSON.parse(target.broadcast_snapshot);
  } catch (e) {}
  if (!bSnap) return false;
  return bSnap.lifeCycleStatus !== 'complete' && bSnap.lifeCycleStatus !== 'completed';
}

function youtubeTargetConflict(target) {
  if (target.provider !== 'youtube') return null;
  if (!target.selected_broadcast_id || !target.broadcast_snapshot) {
    return { error: 'Admission rejected: Selected YouTube destination has no broadcast selected/created.', status: 400 };
  }
  if (!youtubeSelectionUsable(target)) {
    return { error: 'Admission rejected: Selected YouTube broadcast is completed. Please select or create a new active broadcast.', status: 400 };
  }
  return null;
}

function providerTargetConflict(device, target) {
  if (target.provider === 'facebook' && facebookCleanupPending(device.workspace_id, target.external_id)) {
    return { error: 'Facebook live cleanup pending; retry stop before starting another broadcast', status: 409 };
  }
  const conn = db.queryOne('SELECT status FROM provider_connections WHERE workspace_id = ? AND provider = ?', [device.workspace_id, target.provider]);
  if (!conn || conn.status !== 'connected') {
    return { error: `Admission rejected: Selected destination provider ${target.provider} is disconnected.`, status: 400 };
  }
  return youtubeTargetConflict(target);
}

function collectSelectedDestinations(device) {
  const customDestinations = db.queryAll(
    "SELECT id, 'custom' AS target_type FROM custom_rtmp_targets WHERE workspace_id = ? AND selected = 1 ORDER BY created_at ASC",
    [device.workspace_id]
  );
  const providerDestinations = db.queryAll(
    "SELECT *, 'provider' AS target_type FROM provider_targets WHERE workspace_id = ? AND selected = 1 ORDER BY created_at ASC",
    [device.workspace_id]
  );
  const unsupported = providerDestinations.find(target => !['twitch', 'youtube', 'facebook'].includes(target.provider) || !nangoClient.isConfigured());
  if (unsupported) return { conflict: { error: `${unsupported.provider} relay setup is not available yet.`, status: 400 } };

  for (const target of providerDestinations) {
    const conflict = providerTargetConflict(device, target);
    if (conflict) return { conflict };
  }

  const destinationsMap = new Map();
  for (const d of customDestinations) {
    destinationsMap.set(d.id, d);
  }
  for (const d of providerDestinations) {
    destinationsMap.set(d.id, d);
  }
  return { destinations: Array.from(destinationsMap.values()) };
}

function targetInUseConflict(device, destination) {
  const activeSessionWithTarget = db.queryOne(`
    SELECT s.id, s.device_id FROM stream_sessions s
    JOIN stream_session_destinations sd ON s.id = sd.stream_session_id
    WHERE s.workspace_id = ? AND sd.target_id = ? AND s.status IN ('reserved', 'streaming') AND s.device_id != ?
  `, [device.workspace_id, destination.id, device.id]);
  if (!activeSessionWithTarget) return null;
  return { error: `Conflict: Target is already being reserved or streamed to by another device in this workspace.`, status: 409 };
}

function reservationLimitsConflict(device, entitlement, destinations) {
  if (destinations.length > entitlement.maxDestinations) {
    return { error: `Maximum destination limit exceeded. Current plan allows up to ${entitlement.maxDestinations} destination(s).`, status: 400 };
  }
  const activeCount = db.queryOne(
    "SELECT COUNT(*) AS count FROM stream_sessions WHERE workspace_id = ? AND status IN ('reserved', 'streaming')",
    [device.workspace_id]
  ).count;
  if (activeCount >= entitlement.maxActiveBroadcasts) {
    return { error: `Workspace maximum concurrent streams reached (max ${entitlement.maxActiveBroadcasts}).`, status: 400 };
  }
  return null;
}

function reservationExpiry(entitlement) {
  if (!entitlement.paidUntil) return null;
  const graceMs = 2 * 3600 * 1000;
  return new Date(new Date(entitlement.paidUntil).getTime() + graceMs).toISOString();
}

function insertSessionDestination(streamId, destination, now) {
  let snapshot = null;
  if (destination.target_type === 'provider') {
    const pt = db.queryOne("SELECT broadcast_snapshot FROM provider_targets WHERE id = ? AND provider = 'youtube'", [destination.id]);
    snapshot = pt?.broadcast_snapshot || null;
  }
  db.run(
    `INSERT INTO stream_session_destinations (id, stream_session_id, target_id, target_type, status, error_message, broadcast_snapshot, created_at)
     VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)`,
    ['ssd_' + cryptoUtils.generateRandomToken(12), streamId, destination.id, destination.target_type, snapshot, now]
  );
}

function insertReservedSessionRows({ streamId, device, admission, clientId, expiresAt, destinations, now }) {
  const destinationIds = destinations.map(({ id }) => id);
  db.run(
    `INSERT INTO streaming_sessions (id, workspace_id, device_id, status, destinations, started_at, stopped_at, created_at)
     VALUES (?, ?, ?, 'preflight', ?, NULL, NULL, ?)`,
    [streamId, device.workspace_id, device.id, JSON.stringify(destinationIds), now]
  );
  db.run(
    `INSERT INTO stream_sessions (id, workspace_id, device_id, status, expires_at, stream_key_hash, publisher_identity, publish_capability_expires_at, started_at, stopped_at, created_at)
     VALUES (?, ?, ?, 'reserved', ?, ?, ?, ?, NULL, NULL, ?)`,
    [streamId, device.workspace_id, device.id, expiresAt, admission?.hash || device.ingest_key_hash, clientId || null, admission?.expiresAt || null, now]
  );
  return destinationIds;
}

function insertReservation({ device, admission, clientId, entitlement, destinations }) {
  const streamId = 'stream_' + cryptoUtils.generateRandomToken(12);
  const now = new Date().toISOString();
  const expiresAt = reservationExpiry(entitlement);

  const destinationIds = insertReservedSessionRows({ streamId, device, admission, clientId, expiresAt, destinations, now });
  for (const destination of destinations) {
    insertSessionDestination(streamId, destination, now);
  }

  if (!admission) countPublishedSession(device.workspace_id, now);

  if (!admission) db.logAudit({
    workspaceId: device.workspace_id,
    deviceId: device.id,
    action: 'stream.publish_started',
    details: { streamId, destination_ids: destinationIds }
  });
  return {
    session: db.queryOne('SELECT * FROM stream_sessions WHERE id = ?', [streamId]),
    existing: false
  };
}

function streamingPaymentMissing(device, admission, entitlement) {
  if (!entitlement.canStream) return true;
  return Boolean(admission) && !hasPublishPayment(device.workspace_id, entitlement.paidUntil);
}

function reservationPrecheck(device, clientId, admission) {
  if (admission && !activePublishDevice(device, admission.accessSessionId)) {
    return { conflict: { error: 'PUBLISH_UNAUTHORIZED', status: 401 } };
  }
  const existing = db.queryOne(
    "SELECT * FROM stream_sessions WHERE device_id = ? AND status IN ('reserved', 'streaming') ORDER BY created_at DESC LIMIT 1",
    [device.id]
  );
  if (existing) return { conflict: existingSessionConflict(existing, device, clientId, admission) };

  const entitlement = getStrictWorkspaceEntitlement(device.workspace_id);
  if (!streamingPaymentMissing(device, admission, entitlement)) return { entitlement };
  return { conflict: { error: 'Payment Required: An active or trialing subscription is required for streaming.', status: 402 } };
}

export function reservePublishedStream(device, clientId = '', admission = null) {
  if (inflightWorkspaceMutations.has(device.workspace_id)) {
    return { error: 'Conflict: A workspace settings mutation is in progress. Please retry shortly.', status: 409 };
  }
  reapExpiredStreamReservations(device.workspace_id);
  return db.transaction(() => {
    const precheck = reservationPrecheck(device, clientId, admission);
    if (precheck.conflict) return precheck.conflict;
    const entitlement = precheck.entitlement;

    const selected = collectSelectedDestinations(device);
    if (selected.conflict) return selected.conflict;
    const { destinations } = selected;

    if (destinations.length === 0) {
      return { error: 'Select at least one ready destination before starting OBS.', status: 400 };
    }

    // Prevent two devices in same workspace reserving same target concurrently
    for (const destination of destinations) {
      const inUse = targetInUseConflict(device, destination);
      if (inUse) return inUse;
    }

    const limitConflict = reservationLimitsConflict(device, entitlement, destinations);
    if (limitConflict) return limitConflict;

    return insertReservation({ device, admission, clientId, entitlement, destinations });
  });
}


function countPublishedSession(workspaceId, now) {
  const monthStart = now.substring(0, 7) + '-01';
  const monthEnd = new Date(new Date(monthStart).setMonth(new Date(monthStart).getMonth() + 1)).toISOString().substring(0, 10);
  db.run(`INSERT INTO usage_counters (id, workspace_id, metric, value, period_start, period_end, updated_at)
    VALUES (?, ?, 'stream_sessions_count', 1, ?, ?, ?)
    ON CONFLICT(workspace_id, metric, period_start) DO UPDATE SET value = value + 1, updated_at = excluded.updated_at`,
  ['use_' + cryptoUtils.generateRandomToken(12), workspaceId, monthStart, monthEnd, now]);
}

export function hasPublishPayment(workspaceId, paidUntil) {
  return Number.isFinite(Date.parse(paidUntil)) && Boolean(db.queryOne(
    'SELECT 1 FROM paystack_payments WHERE workspace_id = ? AND mode = ? AND paid_until >= ? LIMIT 1',
    [workspaceId, paystackMode(), paidUntil]));
}

export function activePublishDevice(device, accessSessionId = null) {
  const current = db.queryOne("SELECT id FROM devices WHERE id = ? AND workspace_id = ? AND status = 'active'",
    [device.id, device.workspace_id]);
  if (!current) return false;
  if (!accessSessionId) return true;
  const access = db.queryOne('SELECT expires_at FROM device_sessions WHERE id = ? AND device_id = ?', [accessSessionId, device.id]);
  return Number.isFinite(Date.parse(access?.expires_at)) && Date.parse(access.expires_at) > Date.now();
}

function admissionBodyInvalid(body) {
  return !body || Array.isArray(body) || typeof body !== 'object';
}

function admissionBodyHasContent(body, req) {
  return !!Object.keys(body).length || !!new URL(req.url, 'http://localhost').search;
}

function reserveAdmissionCapability(req, device) {
  const publishName = 'ep_' + crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 90000).toISOString();
  const reserved = reservePublishedStream(device, '', {
    hash: crypto.createHash('sha256').update(publishName).digest('hex'), expiresAt,
    accessSessionId: req.authContext.accessSessionId
  });
  if (reserved.error) return reserved;
  return { success: true, streamId: reserved.session.id, publishName, expiresAt };
}

function admissionErrorMarker(result) {
  if (result.error === 'ADMISSION_ALREADY_OPEN') return result.error;
  if (result.status === 402) return 'ADMISSION_PAYMENT_REQUIRED';
  if (result.status === 401) return 'PUBLISH_UNAUTHORIZED';
  return 'ADMISSION_REJECTED';
}

export function installPublishRoutes({ addRoute, json, readBody }) {
addRoute('POST', '/api/device/publish-admission', async (req, res) => {
  const text = (await readBody(req)).trim();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { return json(res, { error: 'ADMISSION_INVALID_PAYLOAD' }, 400); }
  if (admissionBodyInvalid(body) || admissionBodyHasContent(body, req)) {
    return json(res, { error: 'ADMISSION_INVALID_PAYLOAD' }, 400);
  }
  const device = req.authContext.device;
  const result = await serializeStreamOperation('device:' + device.id, () => reserveAdmissionCapability(req, device));
  if (result.error) {
    return json(res, {
      error: admissionErrorMarker(result),
      ...(result.streamId ? { streamId: result.streamId } : {})
    }, result.status);
  }
  return json(res, result);
}, ['operator'], true, 'device');

function relayTally(stream) {
  const relay = { starting: 0, relaying: 0, stalled: 0, failed: 0, stopped: 0, unknown: 0 };
  if (!stream) return relay;
  const destinations = db.queryAll('SELECT target_id FROM stream_session_destinations WHERE stream_session_id = ?', [stream.id]);
  for (const destination of destinations) {
    let state = 'unknown';
    try {
      const candidate = workerManager.getDeliveryStatus(stream.id, destination.target_id)?.relayState;
      if (typeof candidate === 'string' && Object.hasOwn(relay, candidate)) state = candidate;
    } catch {}
    relay[state]++;
  }
  return relay;
}

// Only a containment boolean leaves this boundary, never snapshot metadata.
function deviceCleanupPending(device) {
  return db.queryAll(`SELECT d.broadcast_snapshot FROM stream_session_destinations d
    JOIN stream_sessions s ON s.id = d.stream_session_id
    WHERE s.device_id = ? AND s.workspace_id = ? AND d.status = 'failed' AND d.broadcast_snapshot IS NOT NULL`,
  [device.id, device.workspace_id]).some(d => {
    try { const snap = JSON.parse(d.broadcast_snapshot); return snap?.provider === 'facebook' && snap.cleanupState !== 'ended'; }
    catch { return true; }
  });
}

function currentDeviceStream(device) {
  reapExpiredStreamReservations(device.workspace_id);
  return db.queryOne("SELECT id, status FROM stream_sessions WHERE device_id = ? AND workspace_id = ? AND status IN ('reserved', 'streaming') ORDER BY created_at DESC LIMIT 1", [device.id, device.workspace_id]);
}

addRoute('GET', '/api/device/publish-status', (req, res) => {
  const device = req.authContext.device;
  if (!activePublishDevice(device, req.authContext.accessSessionId)) return json(res, { error: 'PUBLISH_UNAUTHORIZED' }, 401);
  const stream = currentDeviceStream(device);
  return json(res, { success: true, stream: stream || null, relay: relayTally(stream), cleanupPending: deviceCleanupPending(device) });
}, ['operator'], true, 'device');

// Device-safe status polling; never returns contribution or destination credentials.
}
