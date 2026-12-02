// Transport-level helpers shared by the router, the request pipeline and route
// modules. Behavior (status codes, headers, error markers) is unchanged from the
// original inline implementations.
import { appWriteWasBlocked } from './auth-write-fence.js';

export const inflightWorkspaceMutations = new Set();

export async function runWithMutationGuard(workspaceId, res, action) {
  if (inflightWorkspaceMutations.has(workspaceId)) {
    return json(res, { error: 'Conflict: A workspace settings mutation is in progress. Please retry shortly.' }, 409);
  }
  inflightWorkspaceMutations.add(workspaceId);
  try {
    return await action();
  } finally {
    inflightWorkspaceMutations.delete(workspaceId);
  }
}

export function parseCookies(cookieHeader) {
  const list = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach(cookie => {
    const parts = cookie.split('=');
    const name = parts.shift().trim();
    if (name) {
      list[name] = decodeURIComponent(parts.join('='));
    }
  });
  return list;
}

export function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        req.destroy();
        reject(new Error('Payload Too Large'));
      } else {
        body += chunk;
      }
    });
    req.on('end', () => {
      resolve(body);
    });
    req.on('error', err => {
      reject(err);
    });
  });
}

export async function readJson(req, limit = 256 * 1024) {
  const text = await readBody(req, limit);
  return JSON.parse(text || '{}');
}

export function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
}

const rateLimitCache = new Map();
export function rateLimit(key, maxHits, windowMs) {
  if (process.env.DATABASE_URL === ':memory:') {
    return true;
  }
  const now = Date.now();
  const state = rateLimitCache.get(key) || { hits: 0, resetTime: now + windowMs };
  if (now > state.resetTime) {
    state.hits = 1;
    state.resetTime = now + windowMs;
  } else {
    state.hits += 1;
  }
  rateLimitCache.set(key, state);
  return state.hits <= maxHits;
}

export function setSecurityHeaders(res, extraHeaders = {}) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'");
  for (const [key, value] of Object.entries(extraHeaders)) {
    res.setHeader(key, value);
  }
}

const PUBLISH_ERROR = /^[A-Z][A-Z_]+$/;
const CAMERA_ERROR = /^CAMERA_[A-Z_]+$/;

function withNoStore(headers) {
  return { ...headers, 'Cache-Control': 'no-store' };
}

function publishPayload(data, statusCode) {
  if (!data.error || PUBLISH_ERROR.test(data.error)) return data;
  return { error: statusCode === 401 ? 'PUBLISH_UNAUTHORIZED' : 'PUBLISH_REQUEST_DENIED' };
}

function cameraPayload(data, statusCode) {
  if (!data.error || CAMERA_ERROR.test(data.error)) return data;
  return { error: statusCode === 401 ? 'CAMERA_UNAUTHORIZED' : 'CAMERA_REQUEST_DENIED' };
}

export function json(res, data, statusCode = 200, headers = {}) {
  if (res.authRoute || res.publishRoute || res.cameraRoute) headers = withNoStore(headers);
  if (res.publishRoute) data = publishPayload(data, statusCode);
  if (res.cameraRoute) data = cameraPayload(data, statusCode);
  if (appWriteWasBlocked()) {
    data = { error: 'AUTH_DB_BUSY' };
    statusCode = 503;
    headers = { ...headers, 'Retry-After': '1', 'Cache-Control': 'no-store' };
  }
  setSecurityHeaders(res, headers);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json'
  });
  res.end(JSON.stringify(data));
}

export function html(res, content, statusCode = 200) {
  setSecurityHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(content);
}
