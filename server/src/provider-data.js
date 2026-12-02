// Provider connection/target data: Nango sync, destination enrichment and
// Facebook cleanup-pending detection. Extracted verbatim.
import crypto from 'node:crypto';
import * as db from './db.js';
import { nangoClient } from './nango-client.js';
import { workerManager, readFacebookSnapshot } from './worker-manager.js';

export async function syncNangoProvider(workspaceId, provider) {
  const connection = await nangoClient.getConnection(workspaceId, provider);
  const existing = db.queryOne('SELECT * FROM provider_connections WHERE workspace_id = ? AND provider = ?', [workspaceId, provider]);
  if (!connection) {
    if (existing) db.run("UPDATE provider_connections SET status = 'disconnected', updated_at = ? WHERE id = ?", [new Date().toISOString(), existing.id]);
    return null;
  }

  const now = new Date().toISOString();
  const localConnectionId = existing?.id || `pc_nango_${crypto.createHash('sha256').update(`${workspaceId}:${provider}`).digest('hex').slice(0, 24)}`;
  if (existing) {
    db.run("UPDATE provider_connections SET status = 'connected', encrypted_tokens = NULL, updated_at = ? WHERE id = ?", [now, existing.id]);
  } else {
    db.run(
      `INSERT INTO provider_connections (id, workspace_id, provider, encrypted_tokens, status, updated_at)
       VALUES (?, ?, ?, NULL, 'connected', ?)`,
      [localConnectionId, workspaceId, provider, now]
    );
  }

  const targets = await nangoClient.discoverTargets(workspaceId, provider);
  for (const target of targets) {
    const targetId = `pt_nango_${crypto.createHash('sha256').update(`${workspaceId}:${provider}:${target.id}`).digest('hex').slice(0, 24)}`;
    db.run(
      `INSERT INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(workspace_id, provider, external_id) DO UPDATE SET name = excluded.name, provider_connection_id = excluded.provider_connection_id`,
      [targetId, workspaceId, localConnectionId, provider, String(target.id), target.name, now]
    );
  }
  return { provider, status: 'connected', updated_at: connection.updated_at || connection.created || now };
}

const YOUTUBE_STATES = ['created', 'ready', 'testStarting', 'testing', 'liveStarting', 'live', 'complete', 'completed', 'revoked'];
const FACEBOOK_STATES = ['UNPUBLISHED', 'SCHEDULED_UNPUBLISHED', 'SCHEDULED_LIVE', 'LIVE', 'LIVE_STOPPED', 'PROCESSING', 'VOD'];
const RELAY_STATES = ['starting', 'relaying', 'stalled', 'failed', 'stopped'];

function stateOf(value, allowed) {
  return allowed.includes(value) ? value : 'unknown';
}

function publicId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_:-]{1,256}$/.test(value) ? value : null;
}

function destinationLabel(d, workspaceId) {
  if (d.target_type === 'custom') {
    const tgt = db.queryOne('SELECT name FROM custom_rtmp_targets WHERE id = ? AND workspace_id = ?', [d.target_id, workspaceId]);
    return { name: tgt?.name || '', provider: 'Custom RTMP' };
  }
  const tgt = db.queryOne('SELECT name, provider FROM provider_targets WHERE id = ? AND workspace_id = ?', [d.target_id, workspaceId]);
  return { name: tgt?.name || '', provider: stateOf(tgt?.provider, ['youtube', 'facebook', 'twitch']) };
}

function parseBroadcastSnapshot(d) {
  if (!d.broadcast_snapshot) return null;
  try {
    return JSON.parse(d.broadcast_snapshot);
  } catch (e) {
    return null;
  }
}

function safeBroadcast(d, provider, broadcast) {
  if (d.target_type !== 'provider' || !publicId(broadcast?.id)) return null;
  const entry = { id: publicId(broadcast.id), provider };
  if (provider === 'facebook') {
    entry.pageId = publicId(broadcast.pageId);
    entry.status = 'unknown';
  } else if (provider === 'youtube') {
    entry.lifeCycleStatus = stateOf(broadcast.lifeCycleStatus, YOUTUBE_STATES);
  }
  return entry;
}

function safeLabel(name) {
  if (typeof name !== 'string' || /[a-z][a-z0-9+.-]*:\/\//i.test(name)) return '';
  return name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 256);
}

function relaySnapshot(streamId, targetId) {
  let relayState = 'unknown';
  let lastProgressAt = null;
  let bytesWritten = 0;
  try {
    const status = workerManager.getDeliveryStatus(streamId, targetId);
    if (status) {
      relayState = stateOf(status.relayState, RELAY_STATES);
      lastProgressAt = typeof status.lastProgressAt === 'string' && Number.isFinite(Date.parse(status.lastProgressAt))
        ? new Date(status.lastProgressAt).toISOString() : null;
      bytesWritten = Number.isSafeInteger(status.bytesWritten) && status.bytesWritten >= 0 ? status.bytesWritten : 0;
    }
  } catch (e) {}
  return { relayState, lastProgressAt, bytesWritten };
}

async function youtubeStatuses(workspaceId, broadcast) {
  const statuses = { streamStatus: 'unknown', broadcastStatus: 'unknown', healthStatus: 'unknown' };
  try {
    const bRes = await nangoClient.youtubeApiRequest(
      workspaceId,
      `/liveBroadcasts?part=id,status,contentDetails&id=${encodeURIComponent(broadcast.id)}`
    );
    const ytBroadcast = bRes.items?.[0];
    if (!ytBroadcast) return statuses;
    statuses.broadcastStatus = stateOf(ytBroadcast.status?.lifeCycleStatus, YOUTUBE_STATES);
    const boundStreamId = publicId(ytBroadcast.contentDetails?.boundStreamId);
    if (!boundStreamId) return statuses;
    const sRes = await nangoClient.youtubeApiRequest(
      workspaceId,
      `/liveStreams?part=id,status&id=${encodeURIComponent(boundStreamId)}`
    );
    const ytStream = sRes.items?.[0];
    if (!ytStream) return statuses;
    statuses.streamStatus = stateOf(ytStream.status?.streamStatus, ['active', 'inactive', 'created', 'ready', 'error']);
    statuses.healthStatus = stateOf(ytStream.status?.healthStatus?.status, ['good', 'ok', 'bad', 'noData']);
  } catch (e) {
    // Safe fallback
  }
  return statuses;
}

async function facebookBroadcastStatus(workspaceId, streamId, d) {
  try {
    const stored = db.queryOne('SELECT * FROM stream_session_destinations WHERE stream_session_id = ? AND target_id = ?', [streamId, d.target_id]);
    const snapshot = readFacebookSnapshot({ id: streamId, workspace_id: workspaceId }, stored);
    if (!snapshot) return 'unknown';
    const fbStatus = await nangoClient.getFacebookLiveVideoStatus(workspaceId, snapshot.pageId, snapshot.id, snapshot.connectionId);
    return stateOf(fbStatus.status, FACEBOOK_STATES);
  } catch (e) {
    // Safe fallback
    return 'unknown';
  }
}

// Override stored status based on active delivery.
function computedStatus(status, relayState) {
  if (status !== 'pending' && status !== 'active') return status;
  if (relayState === 'relaying') return 'active';
  if (relayState === 'failed') return 'failed';
  if (relayState === 'stopped') return 'stopped';
  if (relayState === 'starting') return 'pending';
  return status;
}

export async function enrichDestinations(workspaceId, streamId, destinations) {
  const safeDestinations = [];
  for (const d of destinations) {
    const label = destinationLabel(d, workspaceId);
    const broadcast = parseBroadcastSnapshot(d);
    let provider = label.provider;
    if (d.target_type === 'provider' && broadcast?.provider === 'facebook') {
      provider = 'facebook';
    }
    // Snapshots remain internal. Construct new response objects, never copy raw fields.
    const safe = {
      target_id: publicId(d.target_id),
      target_type: stateOf(d.target_type, ['provider', 'custom']),
      status: stateOf(d.status, ['pending', 'active', 'failed', 'stopped']),
      error_message: d.error_message ? 'DESTINATION_FAILED' : null,
      name: safeLabel(label.name),
      provider,
      broadcast: null
    };
    const entry = safeBroadcast(d, provider, broadcast);
    if (entry) safe.broadcast = entry;

    let statuses = { streamStatus: 'unknown', broadcastStatus: 'unknown', healthStatus: 'unknown' };
    if (provider === 'youtube' && safe.broadcast?.id) statuses = await youtubeStatuses(workspaceId, broadcast);
    if (provider === 'facebook' && safe.broadcast?.id) {
      statuses.broadcastStatus = await facebookBroadcastStatus(workspaceId, streamId, d);
      safe.broadcast.status = statuses.broadcastStatus;
    }

    const relay = relaySnapshot(streamId, d.target_id);
    safe.delivery = {
      relayState: relay.relayState,
      lastProgressAt: relay.lastProgressAt,
      bytesWritten: relay.bytesWritten,
      streamStatus: statuses.streamStatus,
      broadcastStatus: statuses.broadcastStatus,
      healthStatus: statuses.healthStatus,
      checkedAt: new Date().toISOString()
    };
    if (provider === 'facebook') {
      safe.delivery.broadcastState = statuses.broadcastStatus;
      safe.delivery.receiving = 'unknown';
      safe.cleanupPending = broadcast?.cleanupState !== 'ended' && d.status === 'failed';
    }
    safe.status = computedStatus(safe.status, relay.relayState);
    safeDestinations.push(safe);
  }
  return safeDestinations;
}

export function facebookCleanupPending(workspaceId, pageId) {
  return db.queryAll(`SELECT d.broadcast_snapshot FROM stream_session_destinations d
    JOIN stream_sessions s ON s.id = d.stream_session_id
    WHERE s.workspace_id = ? AND d.status = 'failed' AND d.broadcast_snapshot IS NOT NULL`, [workspaceId]).some(d => {
    try {
      const snapshot = JSON.parse(d.broadcast_snapshot);
      return snapshot?.provider === 'facebook' && snapshot.cleanupState !== 'ended' && (!pageId || !snapshot.pageId || snapshot.pageId === pageId);
    } catch { return true; }
  });
}
