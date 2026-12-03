// Composition root. Route groups are installed here in their original order so
// matching, gates and status codes stay exactly as before; the HTTP pipeline
// lives in request-pipeline.js and authentication in request-auth.js.
import { config } from './config.js';
import * as db from './db.js';
import { addRoute } from './router.js';
import {
  json, readBody, readJson, html, escapeHtml, rateLimit,
  inflightWorkspaceMutations, runWithMutationGuard
} from './http-kit.js';
import { installCameraRoutes } from './camera-rooms.js';
import { installDeviceSummary } from './device-summary.js';
import { verificationAvailable } from './ses-mailer.js';
import { authUser, reserveVerification, sendVerification } from './email-verification.js';
import { installAccountAuth, createAccountAuthRuntime } from './account-auth.js';
import { getStrictWorkspaceEntitlement } from './entitlements.js';
import { expireStreamingSessions } from './stream-ops.js';
import { createAuthAndAuthorize } from './request-auth.js';
import { createRequestHandler } from './request-pipeline.js';
import { installWorkspaceRoutes } from './workspace-routes.js';
import { installDeviceRoutes } from './device-routes.js';
import { installBillingRoutes } from './billing-routes.js';
import { installProviderRoutes } from './provider-routes.js';
import { installBroadcastRoutes } from './broadcast-routes.js';
import { installStreamSetupRoutes } from './stream-setup.js';
import { installStreamControlRoutes } from './stream-control.js';
import { installStreamTargetRoutes } from './stream-targets.js';
import { installPublishRoutes } from './stream-publish.js';
import { installPublishGatewayRoutes } from './publish-gateway.js';
import { installStreamPreviewRoutes } from './stream-preview.js';

export { providerOAuthClient } from './provider-oauth.js';
export { getWorkspaceEntitlement, getStrictWorkspaceEntitlement } from './entitlements.js';
export { drainStreamOperations, expireStreamingSessions } from './stream-ops.js';
export { inflightWorkspaceMutations, runWithMutationGuard } from './http-kit.js';

const authAndAuthorize = createAuthAndAuthorize({ json });

let accountAuthRuntime;
function getAccountAuthRuntime() {
  return accountAuthRuntime ||= createAccountAuthRuntime({ database: db.db, filename: config.DATABASE_URL,
    reserveVerification, verificationAvailable, sendVerification });
}

installAccountAuth({ addRoute, json, readBody, getRuntime: getAccountAuthRuntime, database: db.db, authUser });

const cameraRooms = installCameraRoutes({ addRoute, authAndAuthorize, json, config,
  deviceActive: (id, workspaceId) => !!db.queryOne("SELECT id FROM devices WHERE id = ? AND workspace_id = ? AND status = 'active'", [id, workspaceId]) });

installWorkspaceRoutes({ addRoute, json, readBody });
// Device scope is the exact route's authKind (there is no global bearer allowlist).
installDeviceSummary({ addRoute, json, db, getStrictWorkspaceEntitlement });

installDeviceRoutes({ addRoute, json, readBody, rateLimit });
installBillingRoutes({ addRoute, json, readBody });
installProviderRoutes({ addRoute, json, html, escapeHtml, readJson, runWithMutationGuard });
installBroadcastRoutes({ addRoute, json, readJson, runWithMutationGuard });
installStreamSetupRoutes({ addRoute, json });
installStreamControlRoutes({ addRoute, json, readBody });
installStreamTargetRoutes({ addRoute, json, readBody, readJson, runWithMutationGuard });
installPublishRoutes({ addRoute, json, readBody, inflightWorkspaceMutations });
installPublishGatewayRoutes({ addRoute, json, readBody });
installStreamPreviewRoutes({ addRoute, json });

// --- MAIN HTTP HANDLER ---
export const handleRequest = createRequestHandler({ getRuntime: getAccountAuthRuntime, authAndAuthorize, cameraRooms });

let streamExpiryMonitorInterval = null;
function startStreamExpiryMonitor() {
  if (streamExpiryMonitorInterval) return;
  let running = false;
  streamExpiryMonitorInterval = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await expireStreamingSessions();
    } catch (err) {
      console.error('[StreamExpiryMonitor] Stream cleanup failed; will retry.');
    } finally { running = false; }
  }, 10000);
  if (streamExpiryMonitorInterval.unref) {
    streamExpiryMonitorInterval.unref();
  }
}
startStreamExpiryMonitor();
