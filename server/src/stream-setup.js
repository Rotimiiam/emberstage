// Portal stream setup view: device list, active session and per-destination
// readiness/delivery, built from the same queries as before.
import * as db from './db.js';
import { config } from './config.js';
import { nangoClient } from './nango-client.js';
import { workerManager } from './worker-manager.js';
import { enrichDestinations } from './provider-data.js';

export function installStreamSetupRoutes({ addRoute, json }) {
function relayStateFor(ssd) {
  if (ssd.status === 'failed') return 'failed';
  if (ssd.status === 'stopped') return 'stopped';
  if (ssd.status === 'pending') return 'starting';
  return 'unknown';
}

function readDelivery(ssd, sessionForDelivery, targetId) {
  let relayState = 'unknown';
  let lastProgressAt = null;
  let bytesWritten = 0;
  try {
    const status = ssd ? workerManager.getDeliveryStatus(sessionForDelivery.id, targetId) : null;
    if (status) {
      relayState = status.relayState || 'unknown';
      lastProgressAt = status.lastProgressAt || null;
      bytesWritten = status.bytesWritten || 0;
    } else if (ssd) {
      relayState = relayStateFor(ssd);
    }
  } catch (e) {}
  return { relayState, lastProgressAt, bytesWritten };
}

function customDelivery(sessionForDelivery, targetId) {
  if (!sessionForDelivery) return null;
  const ssd = db.queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ? AND target_id = ?', [sessionForDelivery.id, targetId]);
  if (!ssd) return null;
  const relay = readDelivery(ssd, sessionForDelivery, targetId);
  return {
    relayState: relay.relayState,
    lastProgressAt: relay.lastProgressAt,
    bytesWritten: relay.bytesWritten,
    streamStatus: 'unknown',
    broadcastStatus: 'unknown',
    healthStatus: 'unknown',
    checkedAt: new Date().toISOString()
  };
}

function customTargetRow(target, delivery) {
  return {
    id: target.id,
    name: target.name,
    type: 'custom',
    provider: 'Custom RTMP',
    selected: !!target.selected,
    connected: true,
    ready: true,
    status: 'ready',
    detail: 'Ready to relay through Emberstage.',
    broadcast: null,
    delivery: delivery || null
  };
}

async function youtubeHealth(workspaceId, broadcastId) {
  const health = { streamStatus: 'unknown', broadcastStatus: 'unknown', healthStatus: 'unknown' };
  try {
    const bRes = await nangoClient.youtubeApiRequest(
      workspaceId,
      `/liveBroadcasts?part=id,status,contentDetails&id=${encodeURIComponent(broadcastId)}`
    );
    const ytBroadcast = bRes.items?.[0];
    if (!ytBroadcast) return health;
    health.broadcastStatus = ytBroadcast.status?.lifeCycleStatus || 'unknown';
    const boundStreamId = ytBroadcast.contentDetails?.boundStreamId;
    if (!boundStreamId) return health;
    const sRes = await nangoClient.youtubeApiRequest(
      workspaceId,
      `/liveStreams?part=id,status&id=${encodeURIComponent(boundStreamId)}`
    );
    const ytStream = sRes.items?.[0];
    if (!ytStream) return health;
    health.streamStatus = ytStream.status?.streamStatus || 'unknown';
    health.healthStatus = ytStream.status?.healthStatus?.status || 'unknown';
  } catch (e) {}
  return health;
}

function targetBroadcast(activeSession, target) {
  let snapshotStr = null;
  if (activeSession) {
    const ssd = db.queryOne('SELECT broadcast_snapshot FROM stream_session_destinations WHERE stream_session_id = ? AND target_id = ?', [activeSession.id, target.id]);
    snapshotStr = ssd?.broadcast_snapshot;
  }
  if (!snapshotStr) snapshotStr = target.broadcast_snapshot;
  if (!snapshotStr) return null;
  try {
    return JSON.parse(snapshotStr);
  } catch (e) {
    return null;
  }
}

function disconnectedDetail(provider) {
  return `${provider.charAt(0).toUpperCase() + provider.slice(1)} provider is disconnected. Please connect first.`;
}

function setupResult(ready, detail) {
  return {
    ready,
    status: ready ? 'ready' : 'setup-required',
    detail: ready ? 'Ready for relay preflight through Emberstage.' : detail
  };
}

function youtubeSetupState(target, broadcast, providerConnected, supported) {
  if (!providerConnected) return setupResult(false, disconnectedDetail(target.provider));
  if (!target.selected_broadcast_id || !broadcast) {
    return setupResult(false, 'YouTube broadcast selection or creation is required.');
  }
  if (broadcast.lifeCycleStatus === 'complete' || broadcast.lifeCycleStatus === 'completed') {
    return setupResult(false, 'Selected YouTube broadcast has already completed. Please select/create a new broadcast.');
  }
  return setupResult(supported, '');
}

function providerSetupState(target, broadcast, providerConnected) {
  const supported = ['twitch', 'youtube', 'facebook'].includes(target.provider) && nangoClient.isConfigured() && providerConnected;
  if (target.provider === 'youtube') return youtubeSetupState(target, broadcast, providerConnected, supported);
  if (!providerConnected) return setupResult(false, disconnectedDetail(target.provider));
  return setupResult(supported, '');
}

// Active sessions use their snapshot; idle views inspect the next selection.
async function providerDelivery(workspaceId, target, broadcast, sessionForDelivery) {
  const youtubeBroadcast = target.provider === 'youtube' && broadcast;
  if (!sessionForDelivery && !youtubeBroadcast) return null;
  const ssd = sessionForDelivery
    ? db.queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ? AND target_id = ?', [sessionForDelivery.id, target.id])
    : null;
  if (!ssd && !youtubeBroadcast) return null;
  const relay = readDelivery(ssd, sessionForDelivery, target.id);
  const health = youtubeBroadcast && broadcast.id
    ? await youtubeHealth(workspaceId, broadcast.id)
    : { streamStatus: 'unknown', broadcastStatus: 'unknown', healthStatus: 'unknown' };
  return {
    relayState: sessionForDelivery ? relay.relayState : 'stopped',
    lastProgressAt: relay.lastProgressAt,
    bytesWritten: relay.bytesWritten,
    streamStatus: health.streamStatus,
    broadcastStatus: health.broadcastStatus,
    healthStatus: health.healthStatus,
    checkedAt: new Date().toISOString()
  };
}

async function facebookCleanupState(workspaceId, target, sessionForDelivery) {
  const stored = sessionForDelivery
    ? db.queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ? AND target_id = ?', [sessionForDelivery.id, target.id])
    : db.queryOne(`SELECT d.* FROM stream_session_destinations d JOIN stream_sessions s ON s.id = d.stream_session_id
      WHERE s.workspace_id = ? AND d.target_id = ? AND d.status = 'failed' AND d.broadcast_snapshot IS NOT NULL
      ORDER BY s.created_at DESC LIMIT 1`, [workspaceId, target.id]);
  if (!stored) return null;
  const [safe] = await enrichDestinations(workspaceId, stored.stream_session_id, [stored]);
  return { delivery: safe.delivery, broadcast: safe.broadcast, cleanupPending: Boolean(safe.cleanupPending) };
}

async function providerDestination(workspaceId, target, activeSession, sessionForDelivery) {
  const connection = db.queryOne(
    'SELECT status FROM provider_connections WHERE workspace_id = ? AND provider = ?',
    [workspaceId, target.provider]
  );
  const providerConnected = connection && connection.status === 'connected';
  let broadcast = targetBroadcast(activeSession, target);
  const setup = providerSetupState(target, broadcast, providerConnected);
  let delivery = await providerDelivery(workspaceId, target, broadcast, sessionForDelivery);
  let { ready, status, detail } = setup;
  let cleanupPending = false;

  if (target.provider === 'facebook') {
    const cleanupState = await facebookCleanupState(workspaceId, target, sessionForDelivery);
    if (cleanupState) {
      delivery = cleanupState.delivery;
      broadcast = cleanupState.broadcast;
      cleanupPending = cleanupState.cleanupPending;
      if (cleanupPending) {
        ready = false;
        status = 'cleanup-pending';
        detail = 'Retry stop to end the previous Facebook live video.';
      }
    }
  }

  const destination = {
    id: target.id,
    name: target.name,
    type: 'provider',
    provider: target.provider,
    selected: !!target.selected,
    connected: !!providerConnected,
    ready,
    status,
    detail,
    broadcast,
    delivery
  };
  if (target.provider === 'facebook') {
    Object.assign(destination, {
      draftTitle: target.draft_title || null,
      draftDescription: target.draft_description || null,
      cleanupPending,
      goLiveWarning: 'Starting OBS streaming creates a public Page live broadcast. Each new session creates a new broadcast.'
    });
  }
  return destination;
}

addRoute('GET', '/api/workspaces/:workspaceId/streams/setup', async (req, res) => {
  const { workspaceId } = req.params;
  const ingestServer = config.RTMP_INGEST_BASE_URL;

  const devices = db.queryAll(`
    SELECT id, workspace_id, name, status, linked_at, ingest_key_last4, ingest_key_rotated_at, created_at
    FROM devices WHERE workspace_id = ? ORDER BY created_at DESC
  `, [workspaceId]);

  for (const device of devices) {
    const latestSession = db.queryOne(`
      SELECT id, status, started_at, stopped_at FROM stream_sessions
      WHERE device_id = ? ORDER BY created_at DESC LIMIT 1
    `, [device.id]);
    device.latestSession = latestSession || null;
  }

  const activeSession = db.queryOne(`
    SELECT id, workspace_id, device_id, status, started_at, stopped_at, created_at
    FROM stream_sessions WHERE workspace_id = ? AND status IN ('reserved', 'streaming')
    ORDER BY created_at DESC LIMIT 1
  `, [workspaceId]);

  // Historical failures belong to latestSession, not the current delivery map.
  const sessionForDelivery = activeSession;

  const customs = db.queryAll(
    'SELECT id, name, selected, created_at FROM custom_rtmp_targets WHERE workspace_id = ? ORDER BY created_at ASC',
    [workspaceId]
  );
  const providerResults = db.queryAll(
    'SELECT id, provider, name, selected, selected_broadcast_id, broadcast_snapshot, draft_title, draft_description, created_at FROM provider_targets WHERE workspace_id = ? ORDER BY created_at ASC',
    [workspaceId]
  );

  const destinations = customs.map(target => customTargetRow(target, customDelivery(sessionForDelivery, target.id)));
  for (const target of providerResults) {
    destinations.push(await providerDestination(workspaceId, target, activeSession, sessionForDelivery));
  }

  return json(res, {
    success: true,
    ingestServer,
    devices,
    stream: activeSession || null,
    preview: { enabled: config.STREAM_PREVIEW_ENABLED },
    destinations
  });
}, ['owner', 'operator'], true, 'both');
}
