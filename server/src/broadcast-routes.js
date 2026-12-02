// YouTube broadcast routes under a provider target: list, create, select, update,
// thumbnail and lifecycle transition. Target/provider/session guards are shared;
// status codes and error markers are unchanged.
import * as db from './db.js';
import { nangoClient } from './nango-client.js';

const ACTIVE_SESSION_DESTINATION = `
      SELECT ssd.id FROM stream_session_destinations ssd
      INNER JOIN stream_sessions ss ON ssd.stream_session_id = ss.id
      WHERE ssd.target_id = ? AND ss.status IN ('reserved', 'streaming')
    `;

// Reject settings/binding/deselect/disconnect conflicts while target in active/reserved session.
function targetInActiveSession(targetId) {
  return db.queryOne(ACTIVE_SESSION_DESTINATION, [targetId]);
}

function broadcastDetails(snippet, contentDetails) {
  return {
    boundStreamId: contentDetails.boundStreamId || null,
    scheduledStartTime: snippet.scheduledStartTime || null,
    latencyPreference: contentDetails.latencyPreference || 'normal',
    categoryId: snippet.categoryId || null
  };
}

function mappedBroadcast(broadcast, thumbnailUrl = null) {
  const snippet = broadcast.snippet || {};
  const status = broadcast.status || {};
  const contentDetails = broadcast.contentDetails || {};
  return {
    id: broadcast.id,
    title: snippet.title || '',
    description: snippet.description || '',
    privacyStatus: status.privacyStatus || 'private',
    lifeCycleStatus: status.lifeCycleStatus || 'ready',
    ...broadcastDetails(snippet, contentDetails),
    thumbnailUrl
  };
}

function snapshotThumbnailUrl(broadcast) {
  return broadcast.snippet?.thumbnails?.default?.url || broadcast.snippet?.thumbnails?.medium?.url || null;
}

function storeBroadcastSnapshot(targetId, mapped) {
  db.run('UPDATE provider_targets SET broadcast_snapshot = ? WHERE id = ?', [JSON.stringify(mapped), targetId]);
}

function broadcastAudit(req, workspaceId, action, details) {
  db.logAudit({
    workspaceId,
    userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
    action,
    details
  });
}

export function installBroadcastRoutes({
  addRoute, json, readJson, runWithMutationGuard
}) {
  function deny(res, message, status) {
    json(res, { error: message }, status);
    return null;
  }

  function youtubeTarget(workspaceId, targetId, tenantMessage = 'Target not found or tenant mismatch') {
    const target = db.queryOne('SELECT * FROM provider_targets WHERE id = ? AND workspace_id = ?', [targetId, workspaceId]);
    if (!target) return deny(res, tenantMessage, 404);
    if (target.provider !== 'youtube') return deny(res, 'Broadcasts are only supported for YouTube destinations', 400);
    return target;
  }

  function selectedTarget(workspaceId, targetId) {
    const target = youtubeTarget(workspaceId, targetId);
    if (!target) return null;
    if (!target.selected_broadcast_id) return deny(res, 'No broadcast has been selected', 400);
    return target;
  }

  async function readJsonBody(req, limit) {
    try {
      return { body: await readJson(req, limit) };
    } catch (err) {
      if (err.message === 'Payload Too Large') return { failure: deny(res, 'Payload Too Large', 400) };
      return { failure: deny(res, 'Invalid JSON body', 400) };
    }
  }

  function activeSessionConflict(res) {
    return deny(res, 'Conflict: Destination is currently in an active or reserved streaming session.', 409);
  }
  addRoute('GET', '/api/workspaces/:workspaceId/providers/targets/:targetId/broadcasts', async (req, res) => {
    const { workspaceId, targetId } = req.params;
    const target = youtubeTarget(workspaceId, targetId, 'Target not found');
    if (!target) return;

    try {
      const broadcasts = await nangoClient.getYoutubeBroadcasts(workspaceId, target.external_id);
      return json(res, {
        success: true,
        broadcasts,
        selectedBroadcastId: target.selected_broadcast_id
      });
    } catch (err) {
      return json(res, { error: err.message }, 500);
    }
  }, ['owner', 'operator'], true, 'both');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/broadcasts', async (req, res) => {
    const { workspaceId, targetId } = req.params;
    return runWithMutationGuard(workspaceId, res, async () => {
      const target = youtubeTarget(workspaceId, targetId);
      if (!target) return;
      if (targetInActiveSession(targetId)) return activeSessionConflict(res);

      const parsed = await readJsonBody(req);
      if (parsed.failure) return;
      const { body } = parsed;

      try {
        const boundBroadcast = await nangoClient.createYoutubeBroadcast(workspaceId, target.external_id, {
          title: body.title,
          description: body.description,
          privacyStatus: body.privacyStatus || 'private',
          scheduledStartTime: body.scheduledStartTime,
          latencyPreference: body.latencyPreference || 'normal',
          categoryId: body.categoryId
        });

        const mapped = mappedBroadcast(boundBroadcast);
        db.run(
          'UPDATE provider_targets SET selected_broadcast_id = ?, broadcast_snapshot = ? WHERE id = ?',
          [mapped.id, JSON.stringify(mapped), targetId]
        );
        broadcastAudit(req, workspaceId, 'youtube.broadcast.created', { targetId, broadcastId: mapped.id });
        return json(res, { success: true, broadcast: mapped });
      } catch (err) {
        return json(res, { error: err.message }, 500);
      }
    });
  }, ['owner', 'operator'], true, 'both');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/broadcasts/select', async (req, res) => {
    const { workspaceId, targetId } = req.params;
    return runWithMutationGuard(workspaceId, res, async () => {
      const target = youtubeTarget(workspaceId, targetId);
      if (!target) return;
      if (targetInActiveSession(targetId)) return activeSessionConflict(res);

      const parsed = await readJsonBody(req);
      if (parsed.failure) return;
      const { broadcastId } = parsed.body;
      if (!broadcastId) return json(res, { error: 'broadcastId is required' }, 400);

      try {
        const broadcasts = await nangoClient.getYoutubeBroadcasts(workspaceId, target.external_id);
        const matched = broadcasts.find(b => b.id === broadcastId);
        if (!matched) return json(res, { error: 'Broadcast not found on YouTube channel' }, 404);

        if (matched.lifeCycleStatus === 'complete' || matched.lifeCycleStatus === 'completed') {
          return json(res, { error: 'The selected YouTube broadcast has already been completed and cannot be reused' }, 400);
        }
        const boundStreamId = matched.boundStreamId || matched.contentDetails?.boundStreamId;
        if (!boundStreamId) {
          return json(res, { error: 'Broadcast selection rejected: The selected broadcast does not have a bound liveStream. Streaming is unsupported for unbound broadcasts.' }, 400);
        }

        db.run(
          'UPDATE provider_targets SET selected_broadcast_id = ?, broadcast_snapshot = ? WHERE id = ?',
          [broadcastId, JSON.stringify(matched), targetId]
        );
        broadcastAudit(req, workspaceId, 'youtube.broadcast.selected', { targetId, broadcastId });
        return json(res, { success: true, broadcast: matched });
      } catch (err) {
        return json(res, { error: err.message }, 500);
      }
    });
  }, ['owner', 'operator'], true, 'both');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/broadcasts/update', async (req, res) => {
    const { workspaceId, targetId } = req.params;
    return runWithMutationGuard(workspaceId, res, async () => {
      const target = selectedTarget(workspaceId, targetId);
      if (!target) return;
      if (targetInActiveSession(targetId)) return activeSessionConflict(res);

      const parsed = await readJsonBody(req);
      if (parsed.failure) return;
      const { body } = parsed;

      try {
        const updated = await nangoClient.updateYoutubeBroadcast(workspaceId, target.external_id, target.selected_broadcast_id, {
          title: body.title,
          description: body.description,
          privacyStatus: body.privacyStatus,
          latencyPreference: body.latencyPreference,
          categoryId: body.categoryId
        });

        const mapped = mappedBroadcast(updated, snapshotThumbnailUrl(updated));
        storeBroadcastSnapshot(targetId, mapped);
        broadcastAudit(req, workspaceId, 'youtube.broadcast.updated', { targetId, broadcastId: target.selected_broadcast_id });
        return json(res, { success: true, broadcast: mapped });
      } catch (err) {
        return json(res, { error: err.message }, 500);
      }
    });
  }, ['owner', 'operator'], true, 'both');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/broadcasts/thumbnail', async (req, res) => {
    const { workspaceId, targetId } = req.params;
    return runWithMutationGuard(workspaceId, res, async () => {
      const target = selectedTarget(workspaceId, targetId);
      if (!target) return;
      if (targetInActiveSession(targetId)) return activeSessionConflict(res);

      const parsed = await readJsonBody(req, 4 * 1024 * 1024);
      if (parsed.failure) return;
      const { contentType, dataBase64 } = parsed.body;
      if (!dataBase64) return json(res, { error: 'dataBase64 is required' }, 400);

      try {
        const buffer = Buffer.from(dataBase64, 'base64');
        if (buffer.length > 2 * 1024 * 1024) {
          return json(res, { error: 'Thumbnail exceeds 2MB size limit' }, 400);
        }

        await nangoClient.uploadYoutubeThumbnail(workspaceId, target.external_id, target.selected_broadcast_id, contentType, dataBase64);
        await refreshBroadcastSnapshot(workspaceId, target, targetId);

        broadcastAudit(req, workspaceId, 'youtube.broadcast.thumbnail_uploaded', { targetId, broadcastId: target.selected_broadcast_id });
        return json(res, { success: true });
      } catch (err) {
        return json(res, { error: err.message }, 500);
      }
    });
  }, ['owner', 'operator'], true, 'both');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/broadcasts/transition', async (req, res) => {
    const { workspaceId, targetId } = req.params;
    const target = selectedTarget(workspaceId, targetId);
    if (!target) return;

    const parsed = await readJsonBody(req);
    if (parsed.failure) return;
    const { status } = parsed.body;
    if (status !== 'live' && status !== 'complete') {
      return json(res, { error: 'Status must be live or complete' }, 400);
    }

    try {
      const updated = await nangoClient.transitionYoutubeBroadcast(workspaceId, target.external_id, target.selected_broadcast_id, status);
      const mapped = mappedBroadcast(updated, snapshotThumbnailUrl(updated));
      storeBroadcastSnapshot(targetId, mapped);
      broadcastAudit(req, workspaceId, 'youtube.broadcast.transitioned', {
        targetId, broadcastId: target.selected_broadcast_id, status
      });
      return json(res, { success: true });
    } catch (err) {
      return json(res, { error: err.message }, 500);
    }
  }, ['owner', 'operator'], true, 'both');
}

// Best-effort snapshot refresh after a thumbnail upload; failures are ignored.
async function refreshBroadcastSnapshot(workspaceId, target, targetId) {
  try {
    const getRes = await nangoClient.youtubeApiRequest(workspaceId, `/liveBroadcasts?part=id,snippet,status,contentDetails&id=${encodeURIComponent(target.selected_broadcast_id)}`);
    const updated = getRes.items?.[0];
    if (updated) storeBroadcastSnapshot(targetId, mappedBroadcast(updated, snapshotThumbnailUrl(updated)));
  } catch (e) {}
}
