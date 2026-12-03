// Request pipeline: link-verification metadata, publish scope, camera origin
// policy, CORS, static portal assets, CSRF and route dispatch. Each stage keeps
// the original gate order and returns true only when it already answered.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { json, parseCookies } from './http-kit.js';
import { matchRoute } from './router.js';
import { cameraPath, cameraSecurity, guestCameraSecurity, guestCreateSecurity, cameraError } from './camera-rooms.js';
import { runWithAppWriteContext, appWriteWasBlocked } from './auth-write-fence.js';
import * as Sentry from '@sentry/node';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

const PUBLISH_SCOPED_PATHS = [
  '/api/device/publish-admission',
  '/api/device/publish-status',
  '/api/streams/publish',
  '/api/streams/publish_done'
];

const CAMERA_ASSET_PATHS = ['/camera/camera.js', '/camera/brand.svg', '/camera/inter.ttf', '/camera/inter-license.txt'];
const CAMERA_ROOM_ID = /^\/(?:api\/camera\/rooms|camera\/join)\/([^/]+)(?:\/|$)/;

const BRAND_ASSETS = {
  '/assets/brand/favicon.svg': 'assets/brand/favicon.svg',
  '/assets/brand/emberstage-logo.svg': 'assets/brand/emberstage-logo.svg',
  '/assets/brand/emberstage-wordmark.svg': 'assets/brand/emberstage-wordmark.svg',
  '/assets/css/emberstage_brand.css': 'assets/css/emberstage_brand.css',
  '/assets/fonts/inter-latin.woff2': 'assets/fonts/inter-latin.woff2',
  '/assets/fonts/space-grotesk-latin.woff2': 'assets/fonts/space-grotesk-latin.woff2',
  '/assets/fonts/jetbrains-mono-latin.woff2': 'assets/fonts/jetbrains-mono-latin.woff2',
  '/assets/fonts/LICENSES.txt': 'assets/fonts/LICENSES.txt'
};

const APP_DOCUMENT_HEADERS = {
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src 'self' https://o4512528699752448.ingest.de.sentry.io; worker-src 'self' blob:; media-src 'self' blob:;"
};

const APP_FILES = {
  '/app': { file: 'app.html', encoding: 'utf8', contentType: 'text/html; charset=utf-8', headers: APP_DOCUMENT_HEADERS, notFound: 'Static Portal File Not Found' },
  '/app/': { file: 'app.html', encoding: 'utf8', contentType: 'text/html; charset=utf-8', headers: APP_DOCUMENT_HEADERS, notFound: 'Static Portal File Not Found' },
  '/app/index.html': { file: 'app.html', encoding: 'utf8', contentType: 'text/html; charset=utf-8', headers: APP_DOCUMENT_HEADERS, notFound: 'Static Portal File Not Found' },
  '/app/sentry-browser.js': { file: 'sentry-browser.js', contentType: 'application/javascript; charset=utf-8', headers: { 'X-Content-Type-Options': 'nosniff' }, notFound: 'Sentry Browser SDK Not Built' },
  '/app/hls.light.min.js': { file: 'hls.light.min.js', contentType: 'application/javascript; charset=utf-8', headers: { 'X-Content-Type-Options': 'nosniff' }, notFound: 'Preview Player Not Built' },
  '/app/hls-LICENSE.txt': { file: 'hls-LICENSE.txt', encoding: 'utf8', contentType: 'text/plain; charset=utf-8', headers: { 'X-Content-Type-Options': 'nosniff' }, notFound: 'Preview License Not Found' },
  '/app/app.js': { file: 'app.js', encoding: 'utf8', contentType: 'application/javascript; charset=utf-8', headers: { 'X-Content-Type-Options': 'nosniff' }, notFound: 'Static JS Not Found' },
  '/app/app.css': { file: 'app.css', encoding: 'utf8', contentType: 'text/css; charset=utf-8', headers: { 'X-Content-Type-Options': 'nosniff' }, notFound: 'Static CSS Not Found' }
};

const CSRF_SKIP_PATHS = [
  '/api/auth/register',
  '/api/auth/login',
  '/api/billing/webhook',
  '/api/devices/pair',
  '/api/devices/refresh'
];

const UNSAFE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'];

function markAuthScope(pathname, res) {
  if (!pathname.startsWith('/api/auth/')) return;
  res.authRoute = true;
  res.setHeader('Cache-Control', 'no-store');
}

// Android link verification fetches public metadata without browser headers.
// It grants URL handling only; camera capabilities and approval are unchanged.
function serveAssetLinks(req, res, pathname) {
  if (pathname !== '/.well-known/assetlinks.json') return false;
  if (req.method !== 'GET') {
    json(res, { error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: 'GET' });
    return true;
  }
  try {
    cameraSecurity(req, 'https://live.emberstage.live', true, 'https://live.emberstage.live');
  } catch (error) {
    cameraError(res, error, json);
    return true;
  }
  try {
    const content = fs.readFileSync(path.join(PUBLIC_DIR, 'assetlinks.json'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' });
    res.end(content);
  } catch { json(res, { error: 'APP_LINKS_UNAVAILABLE' }, 404); }
  return true;
}

function applyPublishScope(req, res, pathname) {
  if (!PUBLISH_SCOPED_PATHS.includes(pathname)) return false;
  res.publishRoute = true;
  res.setHeader('Cache-Control', 'no-store');
  if (!pathname.startsWith('/api/device/publish-') || !req.headers.cookie) return false;
  json(res, { error: 'PUBLISH_UNAUTHORIZED' }, 401);
  return true;
}

function cameraGetAsset(pathname, req) {
  return pathname.startsWith('/camera/') && req.method === 'GET';
}

// Camera authorization/origin policy is deliberately stricter than legacy docks.
// Do this before generic CORS, static serving, cookie parsing and route errors.
function applyCameraPolicy(req, res, pathname, cameraRooms) {
  if (!cameraPath(pathname)) return false;
  res.cameraRoute = true;
  try {
    if (process.env.CAMERA_ROOMS_ENABLED !== 'true') {
      json(res, { error: 'CAMERA_DISABLED' }, 503);
      return true;
    }
    const roomId = CAMERA_ROOM_ID.exec(pathname)?.[1];
    const room = roomId ? cameraRooms.get(roomId) : undefined;
    const guestAsset = req.headers.host === 'live.emberstage.live' && CAMERA_ASSET_PATHS.includes(pathname);
    const getAsset = cameraGetAsset(pathname, req);
    if (pathname === '/api/camera/guest-rooms') guestCreateSecurity(req);
    else if (room?.guest || guestAsset) guestCameraSecurity(req, getAsset);
    else cameraSecurity(req, config.CAMERA_PUBLIC_ORIGIN, getAsset, config.APP_BASE_URL);
    if (req.method === 'OPTIONS') {
      json(res, { error: 'CAMERA_ORIGIN_DENIED' }, 403);
      return true;
    }
    // Camera endpoints do not authenticate with ambient web-session cookies.
    req.headers.cookie = undefined;
  } catch (error) {
    cameraError(res, error, json);
    return true;
  }
  return false;
}

// Helper to identify device-safe stream control/bootstrap endpoints
function isDeviceSafeRoute(path) {
  if (path.startsWith('/api/device/') || path.startsWith('/api/devices/')) return true;
  if (!path.startsWith('/api/workspaces/') || !path.includes('/streams')) return false;
  if (/\/streams\/(?:preview(?:\/|$)|[^/]+\/preview(?:\/|$))/.test(path)) return false;
  return !(path.includes('/providers') || path.includes('/billing') || path.includes('/members'));
}

function deviceOriginAllowed(origin) {
  return origin === 'null' || (origin && config.APP_BASE_URL && origin === config.APP_BASE_URL);
}

function setDeviceCorsHeaders(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token');
  res.setHeader('Vary', 'Origin');
}

function appliesWebOriginPolicy(origin, res) {
  if (origin === 'null') {
    json(res, { error: 'Forbidden: Request origin null is not allowed' }, 403);
    return true;
  }
  if (origin && config.APP_BASE_URL && origin !== config.APP_BASE_URL) {
    json(res, { error: 'Forbidden: Request origin is not allowed' }, 403);
    return true;
  }
  return false;
}

function applyOriginPolicy(req, res, pathname) {
  const origin = req.headers['origin'];
  if (isDeviceSafeRoute(pathname)) {
    if (deviceOriginAllowed(origin)) setDeviceCorsHeaders(res, origin);
    else if (origin) {
      json(res, { error: 'Forbidden: Request origin is not allowed' }, 403);
      return true;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return true;
    }
    return false;
  }
  if (res.cameraRoute) return false;
  // Standard origin check for web/admin/provider routes
  return appliesWebOriginPolicy(origin, res);
}

function brandAssetContentType(pathname) {
  if (pathname.endsWith('.woff2')) return 'font/woff2';
  if (pathname.endsWith('.svg')) return 'image/svg+xml';
  if (pathname.endsWith('.txt')) return 'text/plain; charset=utf-8';
  return 'text/css; charset=utf-8';
}

function serveBrandAsset(res, pathname) {
  try {
    const content = fs.readFileSync(path.resolve(PUBLIC_DIR, '../..', BRAND_ASSETS[pathname]));
    res.writeHead(200, {
      'Content-Type': brandAssetContentType(pathname),
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(content);
  } catch {
    json(res, { error: 'Brand Asset Not Found' }, 404);
  }
  return true;
}

function serveAppFile(res, descriptor) {
  try {
    const content = fs.readFileSync(path.join(PUBLIC_DIR, descriptor.file), descriptor.encoding);
    res.writeHead(200, { 'Content-Type': descriptor.contentType, ...descriptor.headers });
    res.end(content);
  } catch {
    json(res, { error: descriptor.notFound }, 404);
  }
  return true;
}

// Safe fixed-path static file serving for the /app portal.
function serveStaticApp(req, res, pathname) {
  if (req.method !== 'GET') return false;
  if (Object.hasOwn(BRAND_ASSETS, pathname)) return serveBrandAsset(res, pathname);
  if (Object.hasOwn(APP_FILES, pathname)) return serveAppFile(res, APP_FILES[pathname]);
  return false;
}

function resolveRoute(req, pathname) {
  const matched = matchRoute(req.method, pathname);
  if (!matched) return null;
  req.params = matched.params;
  if (matched.params.workspaceId) req.workspaceId = matched.params.workspaceId;
  return matched.route;
}

// Verify the framework-signed, database-backed cookie once. Sync camera/device
// authorization consumes this context, never an unsigned session token.
async function prevalidateWebSession(req, getRuntime) {
  const cookies = parseCookies(req.headers.cookie);
  const hasSessionCookie = !!(cookies.session_id || cookies['__Secure-session_id']);
  req.prevalidatedWebSession = null;
  if (hasSessionCookie && !req.headers.authorization) {
    req.prevalidatedWebSession = await getRuntime().session(req);
  }
  return { cookies, hasSessionCookie };
}

function csrfRequired(req, pathname, hasSessionCookie) {
  if (!UNSAFE_METHODS.includes(req.method)) return false;
  if (CSRF_SKIP_PATHS.includes(pathname)) return false;
  return hasSessionCookie && !req.headers.authorization;
}

function csrfTokenValid(session, cookies, req) {
  const csrfCookie = cookies['_csrf'];
  const csrfHeader = req.headers['x-csrf-token'];
  if (!csrfCookie || !csrfHeader) return false;
  try {
    const expected = Buffer.from(session.csrf_secret, 'utf8');
    return crypto.timingSafeEqual(expected, Buffer.from(csrfCookie, 'utf8')) &&
      crypto.timingSafeEqual(expected, Buffer.from(csrfHeader, 'utf8'));
  } catch { return false; }
}

// Database-bound double-submit CSRF on modifying web routes.
function enforceCsrf(req, res, pathname, cookies, hasSessionCookie) {
  if (!csrfRequired(req, pathname, hasSessionCookie)) return false;
  const session = req.prevalidatedWebSession?.session;
  if (!session) {
    json(res, { error: 'Unauthorized: Session invalid' }, 401);
    return true;
  }
  if (!csrfTokenValid(session, cookies, req)) {
    json(res, { error: 'Forbidden: CSRF validation failed' }, 403);
    return true;
  }
  return false;
}

async function executeRoute(req, res, pathname, route) {
  // Keep the blocked-write marker in scope even through nested/outer catches.
  await runWithAppWriteContext(async () => {
    try {
      await route.handler(req, res);
    } catch (err) {
      if (appWriteWasBlocked()) return json(res, { error: 'AUTH_DB_BUSY' }, 503);
      if (res.authRoute) return json(res, { error: 'AUTH_REQUEST_FAILED' }, 500);
      if (cameraPath(pathname)) return cameraError(res, err, json);
      if (res.publishRoute) return json(res, { error: 'PUBLISH_REQUEST_FAILED' }, 500);
      Sentry.captureException(err);
      console.error(`Route execution failed: ${pathname}`, err);
      return json(res, { error: 'Internal Server Error' }, 500);
    }
  });
}

export function createRequestHandler({ getRuntime, authAndAuthorize, cameraRooms }) {
  return async function handleRequest(req, res) {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    markAuthScope(pathname, res);
    if (serveAssetLinks(req, res, pathname)) return;
    if (applyPublishScope(req, res, pathname)) return;
    if (applyCameraPolicy(req, res, pathname, cameraRooms)) return;
    if (applyOriginPolicy(req, res, pathname)) return;
    if (serveStaticApp(req, res, pathname)) return;

    const route = resolveRoute(req, pathname);
    if (!route) {
      return json(res, { error: 'Not Found' }, 404);
    }

    let sessionState;
    try {
      sessionState = await prevalidateWebSession(req, getRuntime);
    } catch {
      return json(res, { error: 'AUTH_UNAVAILABLE' }, 503);
    }
    if (enforceCsrf(req, res, pathname, sessionState.cookies, sessionState.hasSessionCookie)) return;

    // Authentication + Authorization Guard
    const authCtx = authAndAuthorize(req, res, route);
    if (!authCtx) {
      // Response already handled by authAndAuthorize
      return;
    }
    await executeRoute(req, res, pathname, route);
  };
}
