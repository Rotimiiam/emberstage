import test from 'node:test';
import assert from 'node:assert/strict';
import { installAuthPluginRoutes } from '../src/auth-plugin-routes.js';

function routesFixture() {
  const routes = new Map();
  const calls = [];
  const runtimeResponse = () => new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers: { 'Set-Cookie': 'session_id=rotated-session; Path=/; HttpOnly; SameSite=Lax; Secure' }
  });
  installAuthPluginRoutes({
    addRoute: (method, path, handler) => routes.set(`${method} ${path}`, handler),
    json: (res, body, status = 200) => { res.status = status; res.body = body; return res; },
    error: (res, status = 503) => { res.status = status; res.body = { error: 'AUTH_REQUEST_FAILED' }; return res; },
    redirect: () => {},
    originOf: () => 'https://portal.example.invalid',
    originAllowed: () => true,
    admit: () => true,
    readBody: async (req) => JSON.stringify(req.body || {}),
    getRuntime: () => ({ call: async (req, path, body) => { calls.push({ path, body }); return runtimeResponse(); } }),
    resultSession: async () => ({ session: { csrf_secret: 'rotated-csrf' } }),
    csrfCookie: (value) => `_csrf=${value}; Path=/; SameSite=Lax; Secure`,
    settings: { IS_PROD: true }
  });
  return { routes, calls };
}

test('session-replacing plugin routes forward rotated session and matching CSRF cookies', async () => {
  const { routes } = routesFixture();
  for (const [path, body] of [
    ['/api/auth/two-factor/disable', { password: 'synthetic-password' }],
    ['/api/auth/multi-session/set-active', { sessionToken: 'synthetic-session-token' }],
    ['/api/auth/multi-session/revoke', { sessionToken: 'synthetic-session-token' }]
  ]) {
    const handler = routes.get(`POST ${path}`);
    assert.equal(typeof handler, 'function', `${path} must remain registered`);
    const res = { headers: {}, setHeader(name, value) { this.headers[name] = value; } };
    await handler({
      url: path,
      method: 'POST',
      headers: { origin: 'https://portal.example.invalid', cookie: 'session_id=old-session; _csrf=old-csrf' },
      authContext: { user: { auth_role: 'owner' } },
      body
    }, res);

    const cookies = res.headers['Set-Cookie'];
    assert.ok(Array.isArray(cookies), `${path} should forward cookie updates`);
    assert.ok(cookies.some((cookie) => cookie.startsWith('session_id=rotated-session;')));
    assert.ok(cookies.some((cookie) => cookie.startsWith('_csrf=rotated-csrf;')));
    assert.equal(res.status, 200);
  }
});
