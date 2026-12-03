// Explicit Better Auth plugin routes. Kept out of account-auth.js to keep the
// core router small; all origin/CSRF/rate-limit/error gates stay parent-owned.
export function installAuthPluginRoutes({
  addRoute, json, error, redirect, originOf, originAllowed, admit, readBody,
  getRuntime, resultSession, csrfCookie, settings
}) {
  async function forwardPluginJson(req, res, baPath, { method = 'POST', setSessionCookies = false, requireAdmin = false } = {}) {
    if (!originOf(settings)) return error(res, 503);
    if (method === 'POST' && !originAllowed(req, true)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
    if (!admit(req)) return json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
    const role = req.authContext?.user?.auth_role ?? req.authContext?.user?.role;
    if (requireAdmin && role !== 'admin') return json(res, { error: 'Forbidden' }, 403);
    try {
      const body = method === 'POST' ? JSON.parse(await readBody(req) || '{}') : undefined;
      const response = await getRuntime().call(req, baPath, body);
      if (!response.ok) return error(res, response.status >= 500 ? 503 : response.status);
      const cookies = [...response.headers.getSetCookie()];
      if (setSessionCookies) {
        const context = await resultSession(getRuntime(), req, response);
        if (context?.session?.csrf_secret) cookies.push(csrfCookie(context.session.csrf_secret, settings));
      }
      if (cookies.length) res.setHeader('Set-Cookie', cookies);
      const data = await response.json().catch(() => ({ success: true }));
      return json(res, data ?? { success: true }, response.status);
    } catch (caught) { return error(res, caught instanceof SyntaxError ? 400 : 503); }
  }

  function forwardWithCookies(route, baPath, authRequired) {
    addRoute('POST', route, (req, res) => forwardPluginJson(req, res, baPath, { setSessionCookies: true }), null, authRequired);
  }

  addRoute('POST', '/api/auth/two-factor/enable', (_req, res) =>
    json(res, { error: 'AUTH_FEATURE_UNAVAILABLE' }, 503), null, true);

  for (const [route, baPath] of [
    ['/api/auth/two-factor/disable', '/two-factor/disable'],
    ['/api/auth/two-factor/generate-backup-codes', '/two-factor/generate-backup-codes'],
  ]) {
    addRoute('POST', route, (req, res) => forwardPluginJson(req, res, baPath, { setSessionCookies: baPath === '/two-factor/disable' }), null, true);
  }
  forwardWithCookies('/api/auth/two-factor/verify-totp', '/two-factor/verify-totp', false);
  forwardWithCookies('/api/auth/two-factor/verify-backup-code', '/two-factor/verify-backup-code', false);

  addRoute('POST', '/api/auth/magic-link/send', (req, res) => forwardPluginJson(req, res, '/sign-in/magic-link'), null, false);
  addRoute('GET', '/api/auth/magic-link/verify', async (req, res) => {
    if (!originOf(settings)) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
    if (!originAllowed(req, false) || !admit(req)) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
    try {
      const token = new URL(req.url, 'http://localhost').searchParams.get('token');
      if (!token) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
      const response = await getRuntime().call(req, `/magic-link/verify?token=${encodeURIComponent(token)}`);
      if (response.status >= 400) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
      const cookies = [...response.headers.getSetCookie()];
      const context = await resultSession(getRuntime(), req, response);
      if (context?.session?.csrf_secret) cookies.push(csrfCookie(context.session.csrf_secret, settings));
      return redirect(res, '/app', cookies);
    } catch { return redirect(res, '/app?error=AUTH_PROVIDER_FAILED'); }
  }, null, false);

  addRoute('POST', '/api/auth/email-otp/send', (req, res) => forwardPluginJson(req, res, '/email-otp/send-verification-otp'), null, false);
  forwardWithCookies('/api/auth/email-otp/verify', '/sign-in/email-otp', false);

  const sessionRoutes = [
    ['GET', '/api/auth/multi-session/list', '/multi-session/list-device-sessions'],
    ['POST', '/api/auth/multi-session/set-active', '/multi-session/set-active'],
    ['POST', '/api/auth/multi-session/revoke', '/multi-session/revoke'],
  ];
  for (const [method, route, baPath] of sessionRoutes) {
    addRoute(method, route, (req, res) => forwardPluginJson(req, res, baPath, {
      method, setSessionCookies: baPath !== '/multi-session/list-device-sessions'
    }), null, true);
  }

  for (const [method, route, baPath] of [
    ['GET', '/api/auth/admin/users', '/admin/list-users'],
    ['POST', '/api/auth/admin/ban', '/admin/ban-user'],
    ['POST', '/api/auth/admin/unban', '/admin/unban-user'],
    ['POST', '/api/auth/admin/set-role', '/admin/set-role'],
  ]) {
    addRoute(method, route, (req, res) => forwardPluginJson(req, res, baPath, { method, requireAdmin: true }), null, true);
  }
}
