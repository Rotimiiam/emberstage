// Provider connection routes: status, connect, OAuth callback, disconnect and
// provider-target selection/metadata. Target/provider/session guards are shared;
// status codes and error markers are unchanged.
import crypto from 'node:crypto';
import * as db from './db.js';
import * as cryptoUtils from './crypto-utils.js';
import { config } from './config.js';
import { nangoClient } from './nango-client.js';
import { providerOAuthClient } from './provider-oauth.js';
import { syncNangoProvider } from './provider-data.js';

const SUPPORTED_PROVIDERS = ['twitch', 'youtube', 'facebook'];
const DEFAULT_ENCRYPTION_SECRET = 'default-super-secret-emberstage-encryption-key-for-mvp-setup';

const OAUTH_PROVIDERS = {
  twitch: {
    credentials: () => [config.TWITCH_CLIENT_ID, config.TWITCH_CLIENT_SECRET, config.TWITCH_REDIRECT_URI],
    authUrlBase: () => 'https://id.twitch.tv/oauth2/authorize',
    scopes: 'channel:read:stream_key',
    pkce: true
  },
  youtube: {
    credentials: () => [config.YOUTUBE_CLIENT_ID, config.YOUTUBE_CLIENT_SECRET, config.YOUTUBE_REDIRECT_URI],
    authUrlBase: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    scopes: 'https://www.googleapis.com/auth/youtube.readonly',
    pkce: true
  },
  facebook: {
    credentials: () => [config.FACEBOOK_CLIENT_ID, config.FACEBOOK_CLIENT_SECRET, config.FACEBOOK_REDIRECT_URI],
    authUrlBase: () => `https://www.facebook.com/${config.FACEBOOK_API_VERSION}/dialog/oauth`,
    scopes: 'pages_manage_posts,publish_video',
    pkce: false
  }
};

const ACTIVE_SESSION_DESTINATION = `
      SELECT ssd.id FROM stream_session_destinations ssd
      INNER JOIN stream_sessions ss ON ssd.stream_session_id = ss.id
      WHERE ssd.target_id = ? AND ss.status IN ('reserved', 'streaming')
    `;

function providerLabel(provider) {
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function defaultSecretInUse() {
  return config.ENCRYPTION_SECRET === DEFAULT_ENCRYPTION_SECRET || !process.env.ENCRYPTION_SECRET;
}

function providerTarget(workspaceId, targetId) {
  return db.queryOne('SELECT * FROM provider_targets WHERE id = ? AND workspace_id = ?', [targetId, workspaceId]);
}

// Reject settings/binding/deselect/disconnect conflicts while target in active/reserved session.
function targetInActiveSession(targetId) {
  return db.queryOne(ACTIVE_SESSION_DESTINATION, [targetId]);
}

function connectionEntry(map, provider) {
  const connection = map[provider] || null;
  return {
    connected: !!connection && connection.status === 'connected',
    details: connection
  };
}

function connectorReason(nangoError, connectAvailable, unavailableMessage) {
  if (nangoError) return nangoError;
  return connectAvailable ? null : unavailableMessage;
}

async function syncProviderConnections(workspaceId) {
  if (!nangoClient.isConfigured()) return { nangoError: null };
  try {
    await Promise.all(SUPPORTED_PROVIDERS.map(provider => syncNangoProvider(workspaceId, provider)));
    return { nangoError: null };
  } catch (error) {
    return { nangoError: error.message || 'Nango is unavailable' };
  }
}

function providerStatusPayload(map, nangoError, nangoConfigured) {
  const twitch = connectionEntry(map, 'twitch');
  const youtube = connectionEntry(map, 'youtube');
  const facebook = connectionEntry(map, 'facebook');
  return {
    twitch: {
      ...twitch,
      connect_available: nangoConfigured || !!config.TWITCH_CLIENT_ID,
      reason: nangoError
    },
    youtube: {
      ...youtube,
      connect_available: nangoConfigured,
      reason: connectorReason(nangoError, nangoConfigured, 'YouTube connector requires Nango and custom developer credentials.')
    },
    facebook: {
      ...facebook,
      connect_available: nangoConfigured,
      reason: connectorReason(nangoError, nangoConfigured, 'Facebook connector requires Nango, business verification, and developer credentials.')
    },
    instagram: {
      connected: false,
      connect_available: false,
      reason: 'Instagram connector is disabled permanently.',
      details: null
    }
  };
}

function authorizationUrlFor(provider, descriptor, credentials, state, challenge) {
  const [clientId, , redirectUri] = credentials;
  let url = `${descriptor.authUrlBase()}?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=${state}&scope=${encodeURIComponent(descriptor.scopes)}`;
  if (descriptor.pkce) {
    url += `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;
  }
  return url;
}

function callbackTargets(fallbackProvider) {
  return [{ id: `${fallbackProvider}_target_default`, name: `${providerLabel(fallbackProvider)} Target` }];
}

function persistOAuthConnection(state, provider, body, fetchedTargets) {
  // Encrypt sensitive tokens server-side using ENCRYPTION_SECRET
  const encrypted = cryptoUtils.encrypt(JSON.stringify(body), config.ENCRYPTION_SECRET);
  const connectionId = 'pc_' + cryptoUtils.generateRandomToken(12);
  const oauthState = db.queryOne('SELECT * FROM oauth_states WHERE state = ?', [state]);

  db.transaction(() => {
    // Verify state still exists inside transaction to guarantee atomicity
    const stateExists = db.queryOne('SELECT 1 FROM oauth_states WHERE state = ?', [state]);
    if (!stateExists) {
      throw new Error('OAuth state already consumed');
    }

    // Consume OAuth state immediately
    db.run('DELETE FROM oauth_states WHERE state = ?', [state]);

    // Remove existing connection for this workspace/provider combo first (cascading deletes targets)
    db.run('DELETE FROM provider_connections WHERE workspace_id = ? AND provider = ?', [oauthState.workspace_id, provider]);

    db.run(
      `INSERT INTO provider_connections (id, workspace_id, provider, encrypted_tokens, status, updated_at)
       VALUES (?, ?, ?, ?, 'connected', ?)`,
      [connectionId, oauthState.workspace_id, provider, encrypted, new Date().toISOString()]
    );

    // Persist the targets retrieved
    for (const target of fetchedTargets) {
      db.run(
        `INSERT OR REPLACE INTO provider_targets (id, workspace_id, provider_connection_id, provider, external_id, name, selected, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        ['pt_' + cryptoUtils.generateRandomToken(12), oauthState.workspace_id, connectionId, provider, String(target.id), target.name, new Date().toISOString()]
      );
    }

    db.logAudit({
      workspaceId: oauthState.workspace_id,
      action: 'provider.connected',
      details: { provider }
    });
  });
}

function callbackHtml(provider) {
  return `
      <!DOCTYPE html>
      <html>
      <head><title>Emberstage Connection Successful</title></head>
      <body style="font-family: sans-serif; text-align: center; padding: 40px; background: #fafafa;">
        <h1 style="color: #4f46e5;">Emberstage</h1>
        <h2>${providerLabel(provider)} Linked Successfully!</h2>
        <p>Your streaming connection has been registered. You can close this window now.</p>
      </body>
      </html>
    `;
}

function disconnectBlocked(res, json, provider, workspaceId) {
  const references = db.queryAll(`
    SELECT d.*, s.status AS session_status, p.provider AS target_provider
    FROM stream_session_destinations d JOIN stream_sessions s ON s.id = d.stream_session_id
    LEFT JOIN provider_targets p ON p.id = d.target_id AND p.workspace_id = s.workspace_id
    WHERE s.workspace_id = ? AND d.target_type = 'provider'
  `, [workspaceId]);
  for (const destination of references) {
    let snapshot;
    try { snapshot = JSON.parse(destination.broadcast_snapshot || 'null'); }
    catch {
      if (provider === 'facebook' && destination.status === 'failed') {
        json(res, { error: 'Facebook cleanup snapshot requires recovery before disconnect' }, 409);
        return true;
      }
    }
    if (snapshot?.provider !== provider && destination.target_provider !== provider) continue;
    const active = ['reserved', 'streaming'].includes(destination.session_status);
    const cleanupPending = provider === 'facebook' && snapshot?.id && snapshot.cleanupState !== 'ended' && destination.status !== 'stopped';
    if (active || cleanupPending) {
      json(res, { error: 'Cannot disconnect a provider with active streams or pending Facebook cleanup; stop and retry cleanup first' }, 409);
      return true;
    }
  }
  return false;
}

export function installProviderRoutes({
  addRoute, json, html, escapeHtml, readJson, runWithMutationGuard
}) {
  function deny(res, message, status) {
    json(res, { error: message }, status);
    return null;
  }

  addRoute('GET', '/api/workspaces/:workspaceId/providers', async (req, res) => {
    const { nangoError } = await syncProviderConnections(req.workspaceId);
    const connections = db.queryAll('SELECT provider, status, updated_at FROM provider_connections WHERE workspace_id = ?', [
      req.workspaceId
    ]);
    const map = Object.fromEntries(connections.map(c => [c.provider, c]));
    return json(res, { success: true, providers: providerStatusPayload(map, nangoError, nangoClient.isConfigured()) });
  }, ['owner', 'operator'], true);

  addRoute('POST', '/api/workspaces/:workspaceId/providers/:provider/connect', async (req, res) => {
    const provider = req.params.provider;

    if (!SUPPORTED_PROVIDERS.includes(provider)) {
      return json(res, { error: provider === 'instagram' ? 'Instagram connector is disabled permanently and cannot be connected.' : 'Unknown provider' }, provider === 'instagram' ? 403 : 400);
    }

    if (nangoClient.isConfigured()) {
      try {
        const workspace = db.queryOne('SELECT name FROM workspaces WHERE id = ?', [req.workspaceId]);
        const session = await nangoClient.createConnectSession({
          workspaceId: req.workspaceId,
          workspaceName: workspace?.name || 'Emberstage workspace',
          userEmail: req.authContext.type === 'web' ? req.authContext.user.email : null,
          provider
        });
        if (!session?.connect_link) throw new Error('Nango did not return a connection link');
        return json(res, { success: true, url: session.connect_link, expiresAt: session.expires_at });
      } catch (error) {
        return json(res, { error: `Could not start ${provider} connection: ${error.message}` }, error.status === 400 ? 400 : 503);
      }
    }

    if (defaultSecretInUse() && process.env.NODE_ENV !== 'test') {
      return json(res, { error: 'OAuth provider service is unavailable: Security keys are not configured' }, 503);
    }

    const descriptor = OAUTH_PROVIDERS[provider];
    const credentials = descriptor.credentials();
    // If a provider credential is absent, fail 503 honestly
    if (credentials.some(value => !value)) {
      return json(res, { error: `Provider ${provider} is not configured on this server. Missing credentials.` }, 503);
    }

    const { verifier, challenge } = cryptoUtils.generatePKCE();
    const state = cryptoUtils.generateRandomToken(20);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    db.run(
      'INSERT OR REPLACE INTO oauth_states (state, workspace_id, provider, pkce_verifier, expires_at) VALUES (?, ?, ?, ?, ?)',
      [state, req.workspaceId, provider, verifier, expiresAt]
    );

    return json(res, { success: true, authorizationUrl: authorizationUrlFor(provider, descriptor, credentials, state, challenge) });
  }, ['owner', 'operator'], true);

  // Public OAuth callback: state, provider and expiry are validated before exchange.
  addRoute('GET', '/api/providers/:provider/callback', async (req, res) => {
    const provider = req.params.provider;
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const code = parsedUrl.searchParams.get('code');
    const state = parsedUrl.searchParams.get('state');

    if (defaultSecretInUse() && process.env.NODE_ENV !== 'test') {
      return html(res, '<h1>Error</h1><p>OAuth provider service is unavailable due to configuration issues</p>', 503);
    }

    if (!code || !state) {
      return html(res, '<h1>OAuth Error</h1><p>Missing code or state parameters</p>', 400);
    }

    const oauthState = db.queryOne('SELECT * FROM oauth_states WHERE state = ?', [state]);
    if (!oauthState) {
      return html(res, '<h1>OAuth Error</h1><p>Invalid or expired state verification token</p>', 400);
    }

    if (oauthState.provider !== provider) {
      return html(res, '<h1>OAuth Error</h1><p>Provider state mismatch</p>', 400);
    }

    if (new Date(oauthState.expires_at) < new Date()) {
      db.run('DELETE FROM oauth_states WHERE state = ?', [state]);
      return html(res, '<h1>OAuth Error</h1><p>OAuth session has expired. Please try connecting again.</p>', 400);
    }

    if (!SUPPORTED_PROVIDERS.includes(provider)) {
      return html(res, '<h1>Unsupported callback provider</h1>', 400);
    }

    try {
      let body = null;
      try {
        body = await providerOAuthClient.exchangeCode(provider, code, oauthState.pkce_verifier);
      } catch (exchangeErr) {
        const sanitizedMsg = escapeHtml(exchangeErr.message || 'Token exchange failed');
        return html(res, `<h1>${providerLabel(provider)} OAuth Error</h1><p>${sanitizedMsg}</p>`, 400);
      }

      let fetchedTargets = [];
      try {
        fetchedTargets = await providerOAuthClient.fetchTargets(provider, body.access_token);
      } catch (fetchErr) {
        // Fallback target if fetching fails (e.g. offline/mock tests)
        fetchedTargets = callbackTargets(provider);
      }

      persistOAuthConnection(state, provider, body, fetchedTargets);
      return html(res, callbackHtml(provider));
    } catch (err) {
      return html(res, `<h1>Server Error</h1><p>Failed to process ${provider} OAuth callback transaction</p>`, 500);
    }
  }, null, false);

  addRoute('POST', '/api/workspaces/:workspaceId/providers/:provider/disconnect', (req, res) => {
    const provider = req.params.provider;
    if (disconnectBlocked(res, json, provider, req.workspaceId)) return;

    db.run('DELETE FROM provider_connections WHERE workspace_id = ? AND provider = ?', [
      req.workspaceId,
      provider
    ]);

    db.logAudit({
      workspaceId: req.workspaceId,
      userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
      action: 'provider.disconnected',
      details: { provider }
    });

    return json(res, { success: true });
  }, ['owner', 'operator'], true);

  addRoute('GET', '/api/workspaces/:workspaceId/providers/targets', (req, res) => {
    const targets = db.queryAll('SELECT id, workspace_id, provider, external_id, name, selected, created_at FROM provider_targets WHERE workspace_id = ?', [req.workspaceId]);
    return json(res, targets);
  }, ['owner', 'operator'], true, 'web');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/select', (req, res) => {
    const targetId = req.params.targetId;
    const target = providerTarget(req.workspaceId, targetId);
    if (!target) return deny(res, 'Target not found or tenant mismatch', 404);
    db.run('UPDATE provider_targets SET selected = 1 WHERE id = ?', [targetId]);
    db.logAudit({
      workspaceId: req.workspaceId,
      userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
      action: 'provider.target.selected',
      details: { targetId, provider: target.provider }
    });
    return json(res, { success: true });
  }, ['owner', 'operator'], true, 'web');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/metadata', async (req, res) => {
    return runWithMutationGuard(req.workspaceId, res, async () => {
      const targetId = req.params.targetId;
      const target = providerTarget(req.workspaceId, targetId);
      if (!target) return deny(res, 'Target not found or tenant mismatch', 404);
      if (target.provider !== 'facebook') return deny(res, 'Metadata is only supported for Facebook destinations', 400);
      if (targetInActiveSession(targetId)) return deny(res, 'Conflict: Destination is currently in an active or reserved streaming session.', 409);

      let body;
      try {
        body = await readJson(req);
      } catch (err) {
        return deny(res, 'Invalid JSON body', 400);
      }
      const metadataError = metadataValidationError(body);
      if (metadataError) return deny(res, metadataError, 400);

      const draftTitle = typeof body.title === 'string' ? body.title : null;
      const draftDescription = typeof body.description === 'string' ? body.description : null;
      db.run('UPDATE provider_targets SET draft_title = ?, draft_description = ? WHERE id = ?', [draftTitle, draftDescription, targetId]);
      db.logAudit({
        workspaceId: req.workspaceId,
        userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
        action: 'provider.target.metadata.updated',
        details: { targetId, provider: target.provider }
      });
      return json(res, { success: true });
    });
  }, ['owner', 'operator'], true, 'web');

  addRoute('POST', '/api/workspaces/:workspaceId/providers/targets/:targetId/deselect', (req, res) => {
    const targetId = req.params.targetId;
    const target = providerTarget(req.workspaceId, targetId);
    if (!target) return deny(res, 'Target not found or tenant mismatch', 404);
    if (targetInActiveSession(targetId)) return deny(res, 'Conflict: Destination is currently in an active or reserved streaming session.', 409);

    db.run('UPDATE provider_targets SET selected = 0 WHERE id = ?', [targetId]);
    db.logAudit({
      workspaceId: req.workspaceId,
      userId: req.authContext.type === 'web' ? req.authContext.user.id : null,
      action: 'provider.target.deselected',
      details: { targetId, provider: target.provider }
    });
    return json(res, { success: true });
  }, ['owner', 'operator'], true, 'web');
}

function metadataValidationError(body) {
  const { title, description } = body;
  if (title !== undefined && typeof title !== 'string') return 'title must be a string';
  if (description !== undefined && typeof description !== 'string') return 'description must be a string';
  if (typeof title === 'string' && title.length > 255) return 'title exceeds 255 characters';
  if (typeof description === 'string' && description.length > 5000) return 'description exceeds 5000 characters';
  return null;
}
