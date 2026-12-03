// Stream session lifecycle: serialized stop/cleanup, reserved-session reaping
// and the periodic expiry sweep. Extracted verbatim from the router module.
import * as db from './db.js';
import * as cryptoUtils from './crypto-utils.js';
import { workerManager } from './worker-manager.js';
import { getWorkspaceEntitlement } from './entitlements.js';
import { streamPreview } from './stream-preview.js';

export function reapExpiredStreamReservations(workspaceId) {
  const now = new Date().toISOString();
  const canStream = getWorkspaceEntitlement(workspaceId).canStream;
  const expired = db.queryAll(
    "SELECT id FROM stream_sessions WHERE workspace_id = ? AND status = 'reserved' AND (expires_at IS NULL OR expires_at <= ? OR publish_capability_expires_at <= ? OR (? = 0 AND started_at IS NULL))",
    [workspaceId, now, now, Number(canStream)]
  );
  if (expired.length === 0) return;
  db.transaction(() => {
    for (const { id } of expired) {
      db.run("UPDATE stream_sessions SET status = 'stopped', stopped_at = ? WHERE id = ? AND status = 'reserved'", [now, id]);
      db.run("UPDATE streaming_sessions SET status = 'stopped', stopped_at = ? WHERE id = ? AND status = 'preflight'", [now, id]);
      db.run("UPDATE stream_session_destinations SET status = 'stopped' WHERE stream_session_id = ? AND status = 'pending'", [id]);
    }
  });
}

const streamOperationQueues = new Map();
export const streamActivationTimers = new Set();

export async function drainStreamOperations() {
  for (const timer of streamActivationTimers) clearTimeout(timer);
  streamActivationTimers.clear();
  while (streamOperationQueues.size) await Promise.allSettled([...streamOperationQueues.values()]);
}

export function serializeStreamOperation(streamId, operation) {
  const previous = streamOperationQueues.get(streamId) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  streamOperationQueues.set(streamId, current);
  current.finally(() => {
    if (streamOperationQueues.get(streamId) === current) streamOperationQueues.delete(streamId);
  }).catch(() => {});
  return current;
}

export async function stopStreamSession(streamId, workspaceId) {
  return serializeStreamOperation(streamId, async () => {
    const session = db.queryOne('SELECT * FROM stream_sessions WHERE id = ? AND workspace_id = ?', [streamId, workspaceId]);
    if (!session) return { missing: true };

    // Revoke monitor custody/readers before potentially slow provider cleanup.
    // A monitor failure must not prevent stopping the actual broadcast.
    await streamPreview.forget(streamId).catch(() => {});

    const unstoppedFbDestinations = db.queryAll(`
      SELECT * FROM stream_session_destinations
      WHERE stream_session_id = ? AND target_type = 'provider' AND status != 'stopped' AND broadcast_snapshot IS NOT NULL
    `, [streamId]).filter(destination => {
      try {
        const snapshot = JSON.parse(destination.broadcast_snapshot);
        return snapshot?.provider === 'facebook' && snapshot.cleanupState !== 'ended';
      } catch { return true; }
    });

    if (session.status === 'stopped' && unstoppedFbDestinations.length === 0) {
      return { alreadyStopped: true, durationSeconds: 0 };
    }

    await workerManager.stopWorkersForSession(streamId);

    // End remote Facebook live videos
    let hasCleanupError = false;
    let cleanupErrorMessage = '';

    for (const dest of unstoppedFbDestinations) {
      try { await workerManager.cleanupFacebookDestination(session, dest); }
      catch (error) {
        hasCleanupError = true;
        cleanupErrorMessage = error.message;
      }
    }

    const now = new Date().toISOString();
    const durationSeconds = session.started_at ? Math.max(0, (new Date(now) - new Date(session.started_at)) / 1000) : 0;
    const durationHours = durationSeconds / 3600;
    let transitioned = false;

    db.transaction(() => {
      const result = db.run("UPDATE stream_sessions SET status = 'stopped', stopped_at = ? WHERE id = ? AND status != 'stopped'", [now, streamId]);
      transitioned = Number(result.changes) === 1;

      if (session.status === 'stopped' && unstoppedFbDestinations.length > 0) {
        transitioned = true;
      }

      db.run("UPDATE streaming_sessions SET status = 'stopped', stopped_at = ? WHERE id = ?", [now, streamId]);
      db.run("UPDATE stream_session_destinations SET status = 'stopped' WHERE stream_session_id = ? AND status != 'failed'", [streamId]);

      if (session.status !== 'stopped') {
        const monthStart = now.substring(0, 7) + '-01';
        const monthEnd = new Date(new Date(monthStart).setMonth(new Date(monthStart).getMonth() + 1)).toISOString().substring(0, 10);
        const existingCounter = db.queryOne(
          "SELECT id FROM usage_counters WHERE workspace_id = ? AND metric = 'stream_hours' AND period_start = ?",
          [workspaceId, monthStart]
        );
        if (existingCounter) {
          db.run('UPDATE usage_counters SET value = value + ?, updated_at = ? WHERE id = ?', [durationHours, now, existingCounter.id]);
        } else {
          db.run(
            `INSERT INTO usage_counters (id, workspace_id, metric, value, period_start, period_end, updated_at)
             VALUES (?, ?, 'stream_hours', ?, ?, ?, ?)`,
            ['use_' + cryptoUtils.generateRandomToken(12), workspaceId, durationHours, monthStart, monthEnd, now]
          );
        }
      }
    });

    if (hasCleanupError) {
      return { cleanupError: cleanupErrorMessage, durationSeconds };
    }

    return { alreadyStopped: !transitioned, durationSeconds };
  });
}

export async function expireStreamingSessions() {
  const now = Date.now();
  const sessions = db.queryAll("SELECT * FROM stream_sessions WHERE status IN ('reserved', 'streaming')");
  for (const session of sessions) {
    if (session.publish_capability_expires_at &&
        ((session.status === 'reserved' && Date.parse(session.publish_capability_expires_at) <= now) || Date.parse(session.expires_at) <= now)) {
      await stopStreamSession(session.id, session.workspace_id);
      continue;
    }
    const entitlement = getWorkspaceEntitlement(session.workspace_id);
    const device = db.queryOne('SELECT status FROM devices WHERE id = ?', [session.device_id]);
    const expiryGrace = session.status === 'streaming' && !!session.started_at &&
      entitlement.subscriptionStatus !== 'suspended' && Date.parse(entitlement.paidUntil) <= now;
    if (device?.status !== 'active' || (!entitlement.canStream && !expiryGrace)) {
      await stopStreamSession(session.id, session.workspace_id);
      continue;
    }
    if (Number.isFinite(Date.parse(session.expires_at)) && Date.parse(session.expires_at) > now) continue;
    if (entitlement.canStream && !session.publish_capability_expires_at) {
      db.run('UPDATE stream_sessions SET expires_at = ? WHERE id = ?',
        [new Date(Date.parse(entitlement.paidUntil) + 2 * 3600000).toISOString(), session.id]);
    } else {
      await stopStreamSession(session.id, session.workspace_id);
    }
  }
}
