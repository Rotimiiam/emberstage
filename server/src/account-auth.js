import crypto from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';
import { normalizeEmail, verificationAvailable } from './ses-mailer.js';
import { reserveVerification, sendVerification } from './email-verification.js';

const providers = ['google', 'facebook', 'twitch'];
const issuers = { google: 'https://accounts.google.com', facebook: 'https://www.facebook.com', twitch: 'https://id.twitch.tv' };
const random = () => crypto.randomBytes(32).toString('hex');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = marker => { throw new Error(marker); };
const secure = () => config.IS_PROD ? '; Secure' : '';
const cookieName = provider => `account_auth_${provider}`;
const cookie = (provider, value, age) => `${cookieName(provider)}=${value}; Path=/api/auth/${provider}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure()}`;
const startLimits = new Map();
function admitStart(req) {
  const now = Date.now();
  for (const [key, entry] of startLimits) if (entry.until <= now) startLimits.delete(key);
  // Use the socket peer, never a caller-controlled forwarded header.
  const key = req.socket?.remoteAddress || 'unknown';
  const entry = startLimits.get(key) || { until: now + 60_000, hits: 0 };
  if (!startLimits.has(key) && startLimits.size >= 2048) return false;
  startLimits.set(key, entry);
  return ++entry.hits <= 60;
}

function settings(provider) {
  if (!providers.includes(provider)) return null;
  try {
    const origin = new URL(config.APP_BASE_URL);
    const local = !config.IS_PROD && origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    if ((!local && origin.protocol !== 'https:') || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) return null;
    const prefix = `AUTH_${provider.toUpperCase()}`;
    const clientId = config[`${prefix}_CLIENT_ID`];
    const clientSecret = config[`${prefix}_CLIENT_SECRET`];
    if (!clientId || !clientSecret || (provider === 'facebook' && !/^v\d+\.0$/.test(config.AUTH_FACEBOOK_API_VERSION))) return null;
    return { clientId, clientSecret, redirectUri: `${origin.origin}/api/auth/${provider}/callback` };
  } catch { return null; }
}

export function accountAuthConfig() {
  return Object.fromEntries(providers.map(provider => [provider, {
    enabled: !!settings(provider),
    startUrl: `/api/auth/${provider}/start`,
    signupUrl: `/api/auth/${provider}/start?intent=signup`
  }]));
}

// Fixed provider endpoints only, no redirects, no retries, bounded time and body.
// Errors never include response bodies, tokens, secrets, or URLs.
export async function accountAuthJson(url, options = {}, signal = AbortSignal.timeout(15_000)) {
  try {
    const response = await fetch(url, { ...options, signal, redirect: 'error' });
    if (!response.ok || !response.body) fail('AUTH_PROVIDER_FAILED');
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 65_536) fail('AUTH_PROVIDER_FAILED');
        chunks.push(Buffer.from(value));
      }
    } finally { await reader.cancel().catch(() => {}); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { fail('AUTH_PROVIDER_FAILED'); }
}

function tokenRequest(url, code, verifier, cfg, signal, pkce = false) {
  const body = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri, code, grant_type: 'authorization_code' });
  if (pkce) body.set('code_verifier', verifier);
  return accountAuthJson(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }, signal);
}

export function validateGoogleIdentity(idToken, jwks, cfg, nonce) {
  if (typeof idToken !== 'string' || idToken.length > 16_384) fail('AUTH_IDENTITY_INVALID');
  const parts = idToken.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) fail('AUTH_IDENTITY_INVALID');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit) fail('AUTH_IDENTITY_INVALID');
  const keys = jwks?.keys?.filter(key => key.kid === header.kid && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
  if (keys?.length !== 1 || !crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
    crypto.createPublicKey({ key: keys[0], format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) fail('AUTH_IDENTITY_INVALID');
  const now = Date.now() / 1000;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss) ||
      !audiences.includes(cfg.clientId) || (audiences.length > 1 && claims.azp !== cfg.clientId) ||
      (claims.azp !== undefined && claims.azp !== cfg.clientId) ||
      !Number.isFinite(claims.exp) || claims.exp <= now || !Number.isFinite(claims.iat) || claims.iat > now + 60 || claims.iat >= claims.exp ||
      (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now)) ||
      claims.nonce !== nonce || claims.email_verified !== true ||
      typeof claims.sub !== 'string' || !claims.sub.length || claims.sub.length > 255) fail('AUTH_IDENTITY_INVALID');
  const email = normalizeEmail(claims.email);
  if (!email) fail('AUTH_EMAIL_REQUIRED');
  // Google is authoritative for Gmail and verified Workspace domains, not a
  // third-party email that may have changed ownership since Google's check.
  const domain = email.split('@')[1];
  const emailVerified = domain === 'gmail.com' || (typeof claims.hd === 'string' && claims.hd.toLowerCase() === domain);
  return { subject: claims.sub, email, emailVerified };
}

export const accountAuthClient = {
  google: {
    exchangeCode: (code, verifier, cfg, signal) => tokenRequest('https://oauth2.googleapis.com/token', code, verifier, cfg, signal, true),
    fetchJwks: signal => accountAuthJson('https://www.googleapis.com/oauth2/v3/certs', {}, signal)
  },
  async facebook(code, verifier, cfg, signal) {
    const root = `https://graph.facebook.com/${config.AUTH_FACEBOOK_API_VERSION}`;
    const tokens = await tokenRequest(`${root}/oauth/access_token`, code, verifier, cfg, signal);
    if (typeof tokens.access_token !== 'string' || !tokens.access_token.length) fail('AUTH_PROVIDER_FAILED');
    // Facebook's debug_token API requires input_token in the server-to-server
    // query. The app secret stays in Authorization, never a browser redirect.
    const debug = await accountAuthJson(`${root}/debug_token?${new URLSearchParams({ input_token: tokens.access_token })}`, {
      headers: { Authorization: `Bearer ${cfg.clientId}|${cfg.clientSecret}` }
    }, signal);
    const data = debug.data;
    const now = Date.now() / 1000;
    if (!data || data.is_valid !== true || String(data.app_id) !== cfg.clientId || data.type !== 'USER' ||
        !Number.isFinite(data.expires_at) || data.expires_at <= now ||
        !Number.isFinite(data.data_access_expires_at) || data.data_access_expires_at <= now ||
        typeof data.user_id !== 'string' || !data.user_id) fail('AUTH_IDENTITY_INVALID');
    const proof = crypto.createHmac('sha256', cfg.clientSecret).update(tokens.access_token).digest('hex');
    const user = await accountAuthJson(`${root}/me?${new URLSearchParams({ fields: 'id,email', appsecret_proof: proof })}`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    }, signal);
    if (user.id !== data.user_id) fail('AUTH_IDENTITY_INVALID');
    return { subject: user.id, email: normalizeEmail(user.email), emailVerified: false };
  },
  async twitch(code, verifier, cfg, signal) {
    // Current Twitch PKCE supports Confidential clients with client_secret.
    const tokens = await tokenRequest('https://id.twitch.tv/oauth2/token', code, verifier, cfg, signal, true);
    if (typeof tokens.access_token !== 'string' || !tokens.access_token.length) fail('AUTH_PROVIDER_FAILED');
    const validation = await accountAuthJson('https://id.twitch.tv/oauth2/validate', {
      headers: { Authorization: `OAuth ${tokens.access_token}` }
    }, signal);
    if (validation.client_id !== cfg.clientId || typeof validation.user_id !== 'string' || !validation.user_id ||
        !Number.isFinite(validation.expires_in) || validation.expires_in <= 0 ||
        !Array.isArray(validation.scopes) || !validation.scopes.includes('user:read:email')) fail('AUTH_IDENTITY_INVALID');
    const result = await accountAuthJson('https://api.twitch.tv/helix/users', {
      headers: { Authorization: `Bearer ${tokens.access_token}`, 'Client-Id': cfg.clientId }
    }, signal);
    if (result.data?.length !== 1 || result.data[0].id !== validation.user_id) fail('AUTH_IDENTITY_INVALID');
    return { subject: validation.user_id, email: normalizeEmail(result.data[0].email), emailVerified: false };
  }
};

function resolveAccount(provider, identity, intent) {
  const issuer = issuers[provider];
  if (typeof identity.subject !== 'string' || !identity.subject || identity.subject.length > 255) fail('AUTH_IDENTITY_INVALID');
  let existing = db.queryOne('SELECT user_id FROM account_identities WHERE provider = ? AND issuer = ? AND subject = ?', [provider, issuer, identity.subject]);
  // Historical associations are explicit immutable-subject links, not email
  // matching. Preserve them without rewriting historical verification flags.
  if (!existing && provider === 'google') existing = db.queryOne('SELECT user_id FROM google_identities WHERE google_sub = ?', [identity.subject]);
  if (existing) {
    const user = db.queryOne('SELECT * FROM users WHERE id = ?', [existing.user_id]);
    if (!user) fail('AUTH_IDENTITY_INVALID');
    return { user };
  }
  const email = normalizeEmail(identity.email);
  if (!email) fail('AUTH_EMAIL_REQUIRED');
  if (db.queryOne('SELECT id FROM users WHERE email = ? COLLATE NOCASE', [email])) fail('AUTH_EXISTING_SIGNIN_REQUIRED');
  if (intent !== 'signup') fail('AUTH_SIGNUP_REQUIRED');
  const verified = provider === 'google' && identity.emailVerified === true;
  if (!verified && !verificationAvailable()) fail('VERIFICATION_EMAIL_UNAVAILABLE');
  const id = 'u_' + random();
  const workspaceId = 'w_' + random();
  const now = new Date().toISOString();
  // No usable password is generated or stored for provider-only accounts.
  db.run('INSERT INTO users(id,email,password_hash,has_password,email_verification_required,email_verified_at,created_at) VALUES (?,?,?,0,1,?,?)',
    [id, email, '', verified ? now : null, now]);
  db.run('INSERT INTO account_identities(provider,issuer,subject,user_id,created_at) VALUES (?,?,?,?,?)', [provider, issuer, identity.subject, id, now]);
  db.run('INSERT INTO workspaces(id,name,created_at) VALUES (?,?,?)', [workspaceId, `${email.split('@')[0]}'s Workspace`, now]);
  db.run("INSERT INTO memberships(workspace_id,user_id,role) VALUES (?,?,'owner')", [workspaceId, id]);
  const token = verified ? null : reserveVerification(id);
  db.logAudit({ workspaceId, userId: id, action: `auth.register.${provider}`, details: {} });
  return { user: db.queryOne('SELECT * FROM users WHERE id = ?', [id]), token };
}

export function installAccountAuth({ addRoute, json, parseCookies }) {
  function redirect(res, location, cookies = []) {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    res.end();
  }
  for (const provider of providers) {
    addRoute('GET', `/api/auth/${provider}/start`, (req, res) => {
      const cfg = settings(provider);
      if (!cfg) return json(res, { error: 'AUTH_PROVIDER_UNAVAILABLE' }, 503);
      if (req.headers.authorization || parseCookies(req.headers.cookie).session_id) return json(res, { error: 'AUTH_SIGNOUT_REQUIRED' }, 409);
      if (req.headers['sec-fetch-site'] === 'cross-site') return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
      if (!admitStart(req)) return json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
      const query = new URL(req.url, 'http://localhost').searchParams;
      const intent = query.get('intent') || 'signin';
      if (!['signin', 'signup'].includes(intent)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 400);
      const state = random(), browser = random(), verifier = random(), nonce = random();
      const now = Date.now();
      try { db.transaction(() => {
        db.run('DELETE FROM account_auth_states WHERE expires_at <= ?', [now]);
        // Bound durable state storage even when initiation is spammed.
        if (db.queryOne('SELECT COUNT(*) AS count FROM account_auth_states').count >= 1000) fail('AUTH_BUSY');
        db.run('INSERT INTO account_auth_states(state_hash,provider,browser_hash,verifier,nonce,intent,redirect_uri,client_id,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
          [hash(state), provider, hash(browser), verifier, nonce, intent, cfg.redirectUri, cfg.clientId, now + 600_000]);
      }); } catch { return json(res, { error: 'AUTH_BUSY' }, 503); }
      const params = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: cfg.redirectUri, response_type: 'code', state,
        scope: { google: 'openid email profile', facebook: 'public_profile,email', twitch: 'user:read:email' }[provider] });
      if (provider === 'google') params.set('nonce', nonce);
      if (provider === 'google' || provider === 'twitch') {
        params.set('code_challenge', crypto.createHash('sha256').update(verifier).digest('base64url'));
        params.set('code_challenge_method', 'S256');
      }
      const endpoint = { google: 'https://accounts.google.com/o/oauth2/v2/auth',
        facebook: `https://www.facebook.com/${config.AUTH_FACEBOOK_API_VERSION}/dialog/oauth`, twitch: 'https://id.twitch.tv/oauth2/authorize' }[provider];
      redirect(res, `${endpoint}?${params}`, [cookie(provider, browser, 600)]);
    }, null, false);

    addRoute('GET', `/api/auth/${provider}/callback`, async (req, res) => {
      const clearCookie = cookie(provider, '', 0);
      try {
        const cfg = settings(provider);
        const query = new URL(req.url, 'http://localhost').searchParams;
        const state = query.get('state');
        const browser = parseCookies(req.headers.cookie)[cookieName(provider)];
        if (!cfg || !/^[a-f0-9]{64}$/.test(state || '') || !/^[a-f0-9]{64}$/.test(browser || '') ||
            query.getAll('state').length !== 1) fail('AUTH_CALLBACK_INVALID');
        const row = db.transaction(() => db.queryOne('DELETE FROM account_auth_states WHERE state_hash = ? AND provider = ? AND browser_hash = ? RETURNING *',
          [hash(state), provider, hash(browser)]));
        if (!row || !Number.isSafeInteger(row.expires_at) || row.expires_at <= Date.now() ||
            row.redirect_uri !== cfg.redirectUri || row.client_id !== cfg.clientId) fail('AUTH_CALLBACK_INVALID');
        const code = query.get('code');
        if (query.has('error')) fail('AUTH_PROVIDER_DENIED');
        if (!code || code.length > 4096 || query.getAll('code').length !== 1) fail('AUTH_CALLBACK_INVALID');
        if (req.headers.authorization || parseCookies(req.headers.cookie).session_id) fail('AUTH_SIGNOUT_REQUIRED');
        const signal = AbortSignal.timeout(15_000);
        let identity;
        if (provider === 'google') {
          const tokens = await accountAuthClient.google.exchangeCode(code, row.verifier, cfg, signal);
          identity = validateGoogleIdentity(tokens.id_token, await accountAuthClient.google.fetchJwks(signal), cfg, row.nonce);
        } else identity = await accountAuthClient[provider](code, row.verifier, cfg, signal);
        const sessionId = random(), csrf = random();
        const result = db.transaction(() => {
          const resolved = resolveAccount(provider, identity, row.intent);
          db.run('INSERT INTO web_sessions(id,user_id,csrf_secret,expires_at) VALUES (?,?,?,?)',
            [sessionId, resolved.user.id, csrf, new Date(Date.now() + 86_400_000).toISOString()]);
          return resolved;
        });
        const sent = result.token ? await sendVerification(result.user.email, result.token) : true;
        // All browser destinations are fixed same-origin routes; no returnTo.
        redirect(res, sent ? '/app' : '/app?error=VERIFICATION_EMAIL_SEND_FAILED', [clearCookie,
          `session_id=${sessionId}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure()}`,
          `_csrf=${csrf}; Path=/; SameSite=Lax; Max-Age=86400${secure()}`]);
      } catch (error) {
        const safeErrors = ['AUTH_CALLBACK_INVALID', 'AUTH_PROVIDER_DENIED', 'AUTH_SIGNOUT_REQUIRED', 'AUTH_EMAIL_REQUIRED',
          'AUTH_EXISTING_SIGNIN_REQUIRED', 'AUTH_SIGNUP_REQUIRED', 'VERIFICATION_EMAIL_UNAVAILABLE', 'VERIFICATION_EMAIL_RATE_LIMITED'];
        const marker = safeErrors.includes(error.message) ? error.message : 'AUTH_PROVIDER_FAILED';
        redirect(res, `/app?error=${marker}`, [clearCookie]);
      }
    }, null, false);
  }
}
