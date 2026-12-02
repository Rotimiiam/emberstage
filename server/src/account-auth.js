import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { betterAuth } from 'better-auth';
import { verifyPassword } from 'better-auth/crypto';
import { genericOAuth, admin, twoFactor, magicLink, emailOTP, multiSession, haveIBeenPwned, captcha } from 'better-auth/plugins';
import { getOAuthState, getSessionFromCtx } from 'better-auth/api';
import { betterFetch } from '@better-fetch/fetch';
import { decodeJwt, createRemoteJWKSet, customFetch } from 'jose';
import { createProviderTransport } from './provider-transport.js';
import { config } from './config.js';
import { authModels, assertAuthReady, LEGACY_PASSWORD_PREFIX } from './auth-schema.js';
import { createProvisionedAuthDatabase } from './auth-database.js';
import { normalizeEmail, mailer, verificationAvailable } from './ses-mailer.js';

const scrypt = promisify(crypto.scrypt);
const providers = ['google', 'facebook', 'twitch'];
const day = 86_400;
export const AUTH_DISABLED_PATHS = [
  '/verify-email', '/send-verification-email', '/get-access-token', '/refresh-token',
  '/account-info', '/update-user', '/update-session', '/change-email', '/change-password',
  '/set-password', '/verify-password', '/delete-user', '/delete-user/callback',
  '/request-password-reset', '/request-password-reset/callback', '/reset-password',
  '/list-accounts', '/list-sessions', '/revoke-session', '/revoke-sessions',
  '/revoke-other-sessions', '/error', '/ok',
];

// Only imported, explicitly tagged hashes use the old algorithm. New hashes are
// exclusively Better Auth's maintained password implementation.
export async function verifyAccountPassword({ hash, password }) {
  if (typeof hash !== 'string' || typeof password !== 'string' || password.length > 1024) return false;
  if (!hash.startsWith(LEGACY_PASSWORD_PREFIX)) return verifyPassword({ hash, password });
  const [salt, key, extra] = hash.slice(LEGACY_PASSWORD_PREFIX.length).split(':');
  if (extra !== undefined || !/^[a-f0-9]{32}$/i.test(salt || '') || !/^[a-f0-9]{128}$/i.test(key || '')) return false;
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(derived, Buffer.from(key, 'hex'));
}

function originOf(settings) {
  try {
    const url = new URL(settings.APP_BASE_URL);
    const local = !settings.IS_PROD && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((!local && url.protocol !== 'https:') || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
}

function providerSettings(provider, settings) {
  const prefix = `AUTH_${provider.toUpperCase()}`;
  const clientId = settings[`${prefix}_CLIENT_ID`];
  const clientSecret = settings[`${prefix}_CLIENT_SECRET`];
  return originOf(settings) && clientId && clientSecret ? { clientId, clientSecret, disableImplicitSignUp: true } : null;
}

function authOrigin(settings) {
  const origin = originOf(settings);
  if (!origin || typeof settings.AUTH_SECRET !== 'string' || settings.AUTH_SECRET.length < 32 ||
      settings.AUTH_SECRET === settings.ENCRYPTION_SECRET) throw new Error('AUTH_CONFIGURATION_REQUIRED');
  return origin;
}

export function accountAuthConfig(settings = config) {
  const result = Object.fromEntries(providers.map(provider => [provider, {
    enabled: !!providerSettings(provider, settings),
    startUrl: `/api/auth/${provider}/start`,
    signupUrl: `/api/auth/${provider}/start?intent=signup`,
  }]));
  result.features = {
    twoFactor: true,
    magicLink: verificationAvailable(),
    emailOtp: verificationAvailable(),
    multiSession: true,
    haveIBeenPwned: Boolean(settings.AUTH_HIBP_ENABLED),
    captcha: Boolean(settings.TURNSTILE_SITE_KEY && settings.TURNSTILE_SECRET_KEY),
    turnstileSiteKey: settings.TURNSTILE_SITE_KEY || null,
  };
  return result;
}

export function googleProfilePolicy(profile) {
  const email = normalizeEmail(profile.email);
  const domain = email?.split('@')[1];
  return { email, emailVerified: profile.email_verified === true &&
    (domain === 'gmail.com' || (!!domain && typeof profile.hd === 'string' && profile.hd.toLowerCase() === domain)) };
}

// This is the maintained genericOAuth getUserInfo extension, not a token
// exchanger or JWT verifier. Twitch's opaque token is bound to our client and
// immutable subject before the fixed Helix endpoint supplies an email.
export function twitchUserInfo(clientId, fetcher = betterFetch, knownIdentityEmail = () => null) {
  return async tokens => {
    if (!tokens.accessToken) return null;
    const options = { redirect: 'error', retry: 0, timeout: 15_000 };
    const validation = await fetcher('https://id.twitch.tv/oauth2/validate', {
      ...options, headers: { Authorization: `OAuth ${tokens.accessToken}` },
    });
    const valid = validation.data;
    if (validation.error || valid?.client_id !== clientId || typeof valid.user_id !== 'string' ||
        !valid.user_id || valid.user_id.length > 255 || !Number.isFinite(valid.expires_in) || valid.expires_in <= 0 ||
        !Array.isArray(valid.scopes) || !valid.scopes.includes('user:read:email')) return null;
    const result = await fetcher('https://api.twitch.tv/helix/users', {
      ...options, headers: { Authorization: `Bearer ${tokens.accessToken}`, 'Client-Id': clientId },
    });
    const users = result.data?.data;
    if (result.error || !Array.isArray(users) || users.length !== 1 || users[0].id !== valid.user_id) return null;
    const providerEmail = normalizeEmail(users[0].email);
    if (users[0].email !== undefined && users[0].email !== null && users[0].email !== '' && !providerEmail) return null;
    // Only the validated immutable subject may recover an EXISTING identity's
    // canonical email. Never invent an email for new Twitch users or email-merge.
    const email = providerEmail || normalizeEmail(await knownIdentityEmail(valid.user_id));
    if (!email) return null;
    return { id: valid.user_id, email,
      name: users[0].display_name || users[0].login || valid.user_id, emailVerified: false };
  };
}

export async function stripOAuthTokens(data) {
  return { data: { ...data, accessToken: null, refreshToken: null, idToken: null,
    accessTokenExpiresAt: null, refreshTokenExpiresAt: null } };
}

export function facebookUserInfo(clientId, clientSecret, version = 'v25.0', fetcher = betterFetch, knownIdentityEmail = () => null) {
  return async tokens => {
    if (!tokens.accessToken || tokens.idToken) return null;
    const options = { redirect: 'error', retry: 0 };
    const debug = new URL(`https://graph.facebook.com/${version}/debug_token`);
    debug.searchParams.set('input_token', tokens.accessToken);
    debug.searchParams.set('access_token', `${clientId}|${clientSecret}`);
    const validation = await fetcher(debug.href, options);
    const valid = validation.data?.data;
    if (validation.error || valid?.is_valid !== true || valid.app_id !== clientId ||
        typeof valid.user_id !== 'string' || !valid.user_id || valid.user_id.length > 255) return null;
    const me = new URL(`https://graph.facebook.com/${version}/me`);
    me.searchParams.set('fields', 'id,name,email,picture');
    me.searchParams.set('access_token', tokens.accessToken);
    const result = await fetcher(me.href, options);
    const profile = result.data;
    if (result.error || profile?.id !== valid.user_id) return null;
    const provided = normalizeEmail(profile.email);
    if (profile.email !== undefined && profile.email !== null && profile.email !== '' && !provided) return null;
    const email = provided || normalizeEmail(await knownIdentityEmail(valid.user_id));
    return email ? { id: valid.user_id, email, name: profile.name || valid.user_id, emailVerified: false } : null;
  };
}

export function createAccountAuthOptions({ database, schemaOptions = authModels, settings = config, databaseHooks = {},
  passwordHash, transactionalProvisioning = false, policyConnection, providerTransport, sendEmail = mailer.send }) {
  const origin = authOrigin(settings);
  const google = providerSettings('google', settings);
  const facebook = providerSettings('facebook', settings);
  const twitch = providerSettings('twitch', settings);
  const version = settings.AUTH_FACEBOOK_API_VERSION || 'v25.0';
  if (!/^v\d{1,3}\.0$/.test(version)) throw new Error('AUTH_CONFIGURATION_REQUIRED');
  const transport = providerTransport || createProviderTransport({ facebookVersion: version });
  const fetcher = (url, options) => betterFetch(url, { ...options, customFetchImpl: transport.fetch });
  const knownEmail = (provider, subject) => {
    if (!['facebook', 'twitch'].includes(provider) || typeof subject !== 'string' || !subject || subject.length > 255) return null;
    const issuer = provider === 'facebook' ? 'https://www.facebook.com' : 'https://id.twitch.tv';
    return normalizeEmail(policyConnection?.prepare(`SELECT u.auth_email FROM auth_accounts a JOIN users u ON u.id=a.user_id
      WHERE a.provider_id=? AND a.account_id=? AND a.issuer=?`).get(provider, subject, issuer)?.auth_email);
  };
  const genericProviders = [
    ...(google ? [{ ...google, providerId: 'google', pkce: true,
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token',
      scopes: ['openid', 'email', 'profile'], accountSubject: ({ profile }) => profile.sub,
      getToken: transport.getToken({ ...google, providerId: 'google', tokenUrl: 'https://oauth2.googleapis.com/token', pkce: true }),
      // Generic OAuth verifies signature/claims/nonce BEFORE this supported
      // profile hook. Refuse the otherwise allowed missing-ID-token userinfo
      // fallback; decode only with the maintained library after that boundary.
      getUserInfo: async tokens => {
        if (!tokens.idToken) return null;
        const profile = decodeJwt(tokens.idToken);
        const now = Date.now() / 1000;
        if (!Number.isFinite(profile.iat) || !Number.isFinite(profile.exp) || profile.iat > now + 60 || now - profile.iat > 3600 ||
            profile.iat >= profile.exp || profile.exp <= now ||
            (profile.nbf !== undefined && (!Number.isFinite(profile.nbf) || profile.nbf > now)) ||
            typeof profile.sub !== 'string' || !profile.sub || profile.sub.length > 255) return null;
        if ((Array.isArray(profile.aud) && profile.aud.length > 1 && profile.azp !== google.clientId) ||
            (profile.azp !== undefined && profile.azp !== google.clientId)) return null;
        return profile;
      },
      mapProfileToUser: googleProfilePolicy }] : []),
    ...(twitch ? [{ ...twitch, providerId: 'twitch', pkce: true,
      authorizationUrl: 'https://id.twitch.tv/oauth2/authorize', tokenUrl: 'https://id.twitch.tv/oauth2/token',
      getToken: transport.getToken({ ...twitch, providerId: 'twitch', tokenUrl: 'https://id.twitch.tv/oauth2/token', pkce: true }),
      scopes: ['user:read:email'], getUserInfo: twitchUserInfo(twitch.clientId, fetcher, subject => knownEmail('twitch', subject)) }] : []),
    ...(facebook ? [{ ...facebook, providerId: 'facebook', pkce: false,
      authorizationUrl: `https://www.facebook.com/${version}/dialog/oauth`, tokenUrl: `https://graph.facebook.com/${version}/oauth/access_token`,
      scopes: ['email', 'public_profile'],
      getToken: transport.getToken({ ...facebook, providerId: 'facebook', tokenUrl: `https://graph.facebook.com/${version}/oauth/access_token`, pkce: false }),
      getUserInfo: facebookUserInfo(facebook.clientId, facebook.clientSecret, version, fetcher, subject => knownEmail('facebook', subject)) }] : []),
  ];
  return {
    ...schemaOptions, database, baseURL: origin, basePath: '/api/auth', secret: settings.AUTH_SECRET,
    trustedOrigins: [origin], telemetry: { enabled: false }, logger: { disabled: true },
    // Rethrow non-API errors past better-call's unconditional console.error.
    // The bounded runtime call catches them and returns only a fixed marker.
    onAPIError: { throw: true, errorURL: `${origin}/api/auth/failure` },
    disabledPaths: AUTH_DISABLED_PATHS,
    user: { ...schemaOptions.user,
      // This non-input compatibility field is supplied in create.before, not by
      // callers. Physical NOT NULL and the mandatory create hook still enforce it.
      additionalFields: schemaOptions.user.additionalFields,
      validateUserInfo: async ({ user, source }, context) => {
      if (source.action !== 'link-account') return;
      // Library state is already validated/consumed before this policy runs.
      // BA checks the initiating session is live; our stricter policy also
      // requires that exact recent signed session on the callback request.
      const state = await getOAuthState();
      const current = await getSessionFromCtx(context);
      const local = current && policyConnection?.prepare('SELECT email_verification_required,email_verified_at FROM users WHERE id=?').get(current.user.id);
      const age = current ? Date.now() - current.session.createdAt.getTime() : NaN;
      if (!state?.emberstageLinkSessionId || !current || current.session.id !== state.emberstageLinkSessionId ||
          current.user.id !== user.id || !local || (local.email_verification_required === 1 && !local.email_verified_at) ||
          !Number.isFinite(age) || age < 0 || age > 300_000) {
        return { error: 'AUTH_LINK_SESSION_REQUIRED' };
      }
    } },
    emailAndPassword: { enabled: true, minPasswordLength: 8, maxPasswordLength: 1024,
      requireEmailVerification: false, password: { verify: verifyAccountPassword, ...(passwordHash ? { hash: passwordHash } : {}) } },
    emailVerification: { sendOnSignUp: false, sendOnSignIn: false, autoSignInAfterVerification: false },
    session: { ...schemaOptions.session, expiresIn: day, freshAge: 300, disableSessionRefresh: true,
      cookieCache: { enabled: false }, storeSessionInDatabase: true,
      additionalFields: { ...schemaOptions.session?.additionalFields,
        csrfSecret: { type: 'string', required: true, input: false, returned: false, fieldName: 'csrf_secret' } } },
    account: { ...schemaOptions.account, updateAccountOnSignIn: true, storeAccountCookie: false,
      storeStateStrategy: 'database', skipStateCookieCheck: false,
      accountLinking: { enabled: true, disableImplicitLinking: true, allowUnlinkingAll: false,
        trustedProviders: providers, allowDifferentEmails: true, updateUserInfoOnLink: false } },
    advanced: { useSecureCookies: settings.IS_PROD, database: { generateId: ({ model }) =>
      `${model === 'user' ? 'u_' : 'a_'}${crypto.randomBytes(24).toString('hex')}` },
      cookies: { session_token: { name: 'session_id', attributes: { httpOnly: true, sameSite: 'lax', path: '/' } } } },
    socialProviders: {},
    plugins: [
      ...(genericProviders.length ? [genericOAuth({ config: genericProviders }), {
        id: 'emberstage-provider-verification',
        init(context) {
          if (!google) return;
          // Mutate the SAME object captured by genericOAuth's maintained closures.
          const provider = context.socialProviders.find(item => item.id === 'google');
          if (!provider) throw new Error('AUTH_CONFIGURATION_REQUIRED');
          provider.idToken = { jwks: createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'),
            { timeoutDuration: 15_000, [customFetch]: transport.fetch }),
            issuer: ['https://accounts.google.com', 'accounts.google.com'], audience: google.clientId,
            algorithms: ['RS256'], maxTokenAge: '1h' };
          provider.requiresIdTokenNonce = true;
        },
      }] : []),
      admin({ defaultRole: 'user', adminRoles: ['admin'] }),
      twoFactor({
        issuer: 'Emberstage',
        schema: {
          twoFactor: {
            modelName: 'auth_two_factor',
            fields: {
              userId: 'user_id',
              backupCodes: 'backup_codes',
              failedVerificationCount: 'failed_verification_count',
              lockedUntil: 'locked_until'
            }
          }
        }
      }),
      magicLink({
        sendMagicLink: async ({ email, url }) => {
          if (!verificationAvailable()) throw new Error('VERIFICATION_EMAIL_UNAVAILABLE');
          await sendEmail({
            to: email,
            link: url,
            subject: 'Sign in to Emberstage',
            text: `Sign in to your Emberstage account:\n\n${url}\n\nThis link expires shortly. If you did not request this, ignore this email.`
          });
        }
      }),
      emailOTP({
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (!verificationAvailable()) throw new Error('VERIFICATION_EMAIL_UNAVAILABLE');
          await sendEmail({
            to: email,
            link: `${origin}/app#otp=${encodeURIComponent(otp)}`,
            subject: 'Your Emberstage verification code',
            text: `Your Emberstage verification code (${type}): ${otp}\n\nIf you did not request this, ignore this email.`
          });
        }
      }),
      multiSession({ maximumSessions: 5 }),
      ...(settings.AUTH_HIBP_ENABLED ? [haveIBeenPwned()] : []),
      ...(settings.TURNSTILE_SECRET_KEY && settings.TURNSTILE_SITE_KEY
        ? [captcha({ provider: 'cloudflare-turnstile', secretKey: settings.TURNSTILE_SECRET_KEY })] : []),
    ],
    experimental: { instrumentation: { enabled: false } },
    databaseHooks: { ...databaseHooks,
      user: { ...databaseHooks.user,
        create: { ...databaseHooks.user?.create, before: async (data, context) => {
          const base = { ...data, legacyEmail: data.email, legacyPasswordHash: '', hasPassword: 0,
            verificationRequired: 1, verifiedAt: data.emailVerified === true ? new Date() : null };
          if (databaseHooks.user?.create?.before) return databaseHooks.user.create.before(base, context);
          if (!transactionalProvisioning) throw new Error('AUTH_PROVISIONING_REQUIRED');
          return { data: base };
        } } },
      account: { ...databaseHooks.account,
        create: { ...databaseHooks.account?.create, before: async data => {
          const issuers = { credential: 'emberstage', google: 'https://accounts.google.com',
            facebook: 'https://www.facebook.com', twitch: 'https://id.twitch.tv' };
          if (!issuers[data.providerId]) throw new Error('AUTH_PROVIDER_DENIED');
          return stripOAuthTokens({ ...data, issuer: issuers[data.providerId] });
        } },
        update: { ...databaseHooks.account?.update, before: stripOAuthTokens } },
      session: { ...databaseHooks.session,
        create: { ...databaseHooks.session?.create, before: async data => ({ data: {
          ...data, csrfSecret: crypto.randomBytes(32).toString('hex'),
        } }) } } },
  };
}

export function installAccountAuth({ addRoute, json, readBody, getRuntime, database, authUser, settings = config }) {
  const limits = new Map();
  function admit(req) {
    const now = Date.now();
    for (const [key, value] of limits) if (value.until <= now) limits.delete(key);
    const key = req.socket?.remoteAddress || 'unknown';
    if (!limits.has(key) && limits.size >= 2048) return false;
    const value = limits.get(key) || { until: now + 60_000, hits: 0 };
    limits.set(key, value);
    return ++value.hits <= 20;
  }
  function originAllowed(req, requireOrigin = false) {
    return req.headers['sec-fetch-site'] !== 'cross-site' &&
      (req.headers.origin ? req.headers.origin === originOf(settings) : !requireOrigin);
  }
  function redirect(res, location, cookies = []) {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
      ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
    res.end();
  }
  async function resultSession(runtime, req, response) {
    const cookies = new Map();
    for (const piece of (req.headers.cookie || '').split(';')) {
      const index = piece.indexOf('=');
      if (index >= 0) cookies.set(piece.slice(0, index).trim(), piece.slice(index + 1).trim());
    }
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(';', 1)[0], index = pair.indexOf('=');
      cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    return runtime.session({ headers: { ...req.headers, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
  }
  const error = (res, status = 400) => json(res, { error: 'AUTH_REQUEST_FAILED' }, status);
  const recent = session => {
    const age = Date.now() - Date.parse(session?.created_at);
    return Number.isFinite(age) && age >= 0 && age <= 300_000;
  };
  for (const [route, path] of [['register', '/sign-up/email'], ['login', '/sign-in/email']]) {
    addRoute('POST', `/api/auth/${route}`, async (req, res) => {
      if (!originOf(settings)) return json(res, { error: route === 'register' ? 'VERIFICATION_EMAIL_UNAVAILABLE' : 'AUTH_REQUEST_FAILED' }, 503);
      if (!originAllowed(req, true)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
      if (!admit(req)) return json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
      if (req.prevalidatedWebSession) return json(res, { error: 'AUTH_SIGNOUT_REQUIRED' }, 409);
      try {
        const payload = JSON.parse(await readBody(req));
        const email = normalizeEmail(payload?.email);
        if (!email || typeof payload.password !== 'string' || !payload.password.length || payload.password.length > 1024 ||
            (route === 'register' && payload.password.length < 8)) return error(res);
        const workspaceName = typeof payload.workspaceName === 'string' ? payload.workspaceName.trim() : '';
        if (route === 'register' && (!workspaceName || workspaceName.length > 128)) return error(res);
        const runtime = getRuntime();
        const response = await runtime.call(req, path, { email, password: payload.password,
          ...(route === 'register' ? { name: email.split('@')[0], workspaceName } : {}), rememberMe: true });
        if (!response.ok) {
          if (['VERIFICATION_EMAIL_UNAVAILABLE', 'VERIFICATION_EMAIL_RATE_LIMITED'].includes(response.emberstageBusinessError)) {
            return json(res, { error: response.emberstageBusinessError }, response.status);
          }
          const status = response.status >= 500 ? 503 : route === 'register' && ![401, 403, 429].includes(response.status) ? 400 : response.status;
          return error(res, status);
        }
        const context = await resultSession(runtime, req, response);
        if (!context) return error(res, 503);
        res.setHeader('Set-Cookie', [...response.headers.getSetCookie(), csrfCookie(context.session.csrf_secret, settings)]);
        const workspace = route === 'register' ? database.prepare(`SELECT w.id,w.name FROM workspaces w
          JOIN memberships m ON m.workspace_id=w.id WHERE m.user_id=? AND m.role='owner' LIMIT 1`).get(context.user.id) : null;
        return json(res, { success: true, user: authUser(context.user), ...(workspace ? { workspace } : {}),
          ...(response.emberstageProvisioned?.length ? { verificationEmailSent: response.emberstageProvisioned[0].verificationEmailSent ?? true,
            ...(response.emberstageProvisioned[0].verificationEmailSent === false ? { message: 'VERIFICATION_EMAIL_SEND_FAILED' } : {}) } : {}) }, route === 'register' ? 201 : 200);
      } catch (caught) { return error(res, caught instanceof SyntaxError ? 400 : 503); }
    }, null, false);
  }
  addRoute('POST', '/api/auth/logout', async (req, res) => {
    try {
      const response = await getRuntime().call(req, '/sign-out', {});
      if (!response.ok) return error(res, 503);
      res.setHeader('Set-Cookie', [...response.headers.getSetCookie(), ...clearAccountCookies(settings)]);
      return json(res, { success: true });
    } catch { return error(res, 503); }
  });
  for (const provider of providers) {
    addRoute('GET', `/api/auth/${provider}/start`, async (req, res) => {
      if (!providerSettings(provider, settings)) return json(res, { error: 'AUTH_PROVIDER_UNAVAILABLE' }, 503);
      if (!originAllowed(req)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
      if (!admit(req)) return json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
      if (req.headers.authorization || req.prevalidatedWebSession) return json(res, { error: 'AUTH_SIGNOUT_REQUIRED' }, 409);
      const query = new URL(req.url, 'http://localhost').searchParams;
      const intent = query.get('intent') || 'signin';
      if (!['signin', 'signup'].includes(intent) || query.getAll('intent').length > 1) return error(res);
      try {
        // Navigation GETs normally omit Origin. The external origin/fetch-site
        // gates above passed; this server-owned framework POST uses our origin.
        const internalRequest = { ...req, headers: { ...req.headers, origin: originOf(settings) } };
        const response = await getRuntime().call(internalRequest, '/sign-in/social', { provider, requestSignUp: intent === 'signup',
          callbackURL: `${originOf(settings)}/app`, errorCallbackURL: `${originOf(settings)}/api/auth/failure`, disableRedirect: true });
        if (!response.ok) return error(res, 503);
        const body = await response.json();
        if (typeof body.url !== 'string') return error(res, 503);
        return redirect(res, body.url, response.headers.getSetCookie());
      } catch { return error(res, 503); }
    }, null, false);
    addRoute('GET', `/api/auth/callback/${provider}`, async (req, res) => {
      if (req.prevalidatedWebSession && !recent(req.prevalidatedWebSession.session)) {
        return redirect(res, '/app?error=AUTH_RECENT_LOGIN_REQUIRED');
      }
      try {
        const runtime = getRuntime();
        const response = await runtime.call(req, `/callback/${provider}`);
        const location = response.headers.get('location');
        if (response.status !== 302 || location !== `${originOf(settings)}/app`) {
          return redirect(res, '/app?error=AUTH_PROVIDER_FAILED', response.headers.getSetCookie());
        }
        const context = await resultSession(runtime, req, response);
        if (!context) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
        const failedMail = response.emberstageProvisioned?.some(item => item.verificationEmailSent === false);
        return redirect(res, failedMail ? '/app?error=VERIFICATION_EMAIL_SEND_FAILED' : '/app',
          [...response.headers.getSetCookie(), csrfCookie(context.session.csrf_secret, settings)]);
      } catch { return redirect(res, '/app?error=AUTH_PROVIDER_FAILED'); }
    }, null, false);
    addRoute('POST', `/api/auth/${provider}/link/start`, async (req, res) => {
      if (!originAllowed(req, true)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
      if (!providerSettings(provider, settings)) return json(res, { error: 'AUTH_PROVIDER_UNAVAILABLE' }, 503);
      if (!recent(req.authContext.session)) return json(res, { error: 'AUTH_RECENT_LOGIN_REQUIRED' }, 403);
      try {
        const response = await getRuntime().call(req, '/link-social', { provider,
          callbackURL: `${originOf(settings)}/app`, errorCallbackURL: `${originOf(settings)}/api/auth/failure`, disableRedirect: true });
        if (!response.ok) return error(res, response.status >= 500 ? 503 : response.status);
        const body = await response.json();
        res.setHeader('Set-Cookie', response.headers.getSetCookie());
        return json(res, { success: true, url: body.url });
      } catch { return error(res, 503); }
    });
    addRoute('POST', `/api/auth/${provider}/unlink`, async (req, res) => {
      if (!originAllowed(req, true) || !recent(req.authContext.session)) return json(res, { error: 'AUTH_RECENT_LOGIN_REQUIRED' }, 403);
      // A code rollback must not silently revive a revoked imported identity.
      const historical = database.prepare('SELECT 1 FROM account_identities WHERE user_id=? AND provider=?').get(req.authContext.user.id, provider);
      const historicalGoogle = provider === 'google' && database.prepare('SELECT 1 FROM google_identities WHERE user_id=?').get(req.authContext.user.id);
      if (historical || historicalGoogle) return json(res, { error: 'AUTH_LEGACY_UNLINK_UNAVAILABLE' }, 409);
      try {
        const response = await getRuntime().call(req, '/unlink-account', { providerId: provider });
        if (!response.ok) return error(res, response.status >= 500 ? 503 : response.status);
        return json(res, { success: true });
      } catch { return error(res, 503); }
    });
  }
  addRoute('GET', '/api/auth/failure', (req, res) => redirect(res, '/app?error=AUTH_PROVIDER_FAILED'), null, false);

  async function forwardPluginJson(req, res, baPath, { method = 'POST', setSessionCookies = false, requireAdmin = false } = {}) {
    if (!originOf(settings)) return error(res, 503);
    if (method === 'POST' && !originAllowed(req, true)) return json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
    if (!admit(req)) return json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
    if (requireAdmin && (req.authContext?.user?.auth_role ?? req.authContext?.user?.role) !== 'admin') return json(res, { error: 'Forbidden' }, 403);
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

  // Two-Factor (TOTP + backup codes)
  for (const [route, baPath, setCookies] of [
    ['/api/auth/two-factor/enable', '/two-factor/enable', false],
    ['/api/auth/two-factor/disable', '/two-factor/disable', false],
    ['/api/auth/two-factor/generate-backup-codes', '/two-factor/generate-backup-codes', false],
  ]) {
    addRoute('POST', route, (req, res) => forwardPluginJson(req, res, baPath, { setSessionCookies: setCookies }), null, true);
  }
  for (const [route, baPath] of [
    ['/api/auth/two-factor/verify-totp', '/two-factor/verify-totp'],
    ['/api/auth/two-factor/verify-backup-code', '/two-factor/verify-backup-code'],
  ]) {
    addRoute('POST', route, (req, res) => forwardPluginJson(req, res, baPath, { setSessionCookies: true }), null, false);
  }

  // Magic Link & Email OTP (uses SES mailer)
  addRoute('POST', '/api/auth/magic-link/send', (req, res) => forwardPluginJson(req, res, '/sign-in/magic-link'), null, false);
  addRoute('GET', '/api/auth/magic-link/verify', async (req, res) => {
    if (!originOf(settings)) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
    if (!originAllowed(req, false) || !admit(req)) return redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
    try {
      const url = new URL(req.url, 'http://localhost');
      const token = url.searchParams.get('token');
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
  addRoute('POST', '/api/auth/email-otp/verify', (req, res) => forwardPluginJson(req, res, '/sign-in/email-otp', { setSessionCookies: true }), null, false);

  // Multi-Session
  addRoute('GET', '/api/auth/multi-session/list', (req, res) => forwardPluginJson(req, res, '/multi-session/list-device-sessions', { method: 'GET' }), null, true);
  addRoute('POST', '/api/auth/multi-session/set-active', (req, res) => forwardPluginJson(req, res, '/multi-session/set-active', { setSessionCookies: true }), null, true);
  addRoute('POST', '/api/auth/multi-session/revoke', (req, res) => forwardPluginJson(req, res, '/multi-session/revoke'), null, true);

  // Admin
  addRoute('GET', '/api/auth/admin/users', (req, res) => forwardPluginJson(req, res, '/admin/list-users', { method: 'GET', requireAdmin: true }), null, true);
  addRoute('POST', '/api/auth/admin/ban', (req, res) => forwardPluginJson(req, res, '/admin/ban-user', { requireAdmin: true }), null, true);
  addRoute('POST', '/api/auth/admin/unban', (req, res) => forwardPluginJson(req, res, '/admin/unban-user', { requireAdmin: true }), null, true);
  addRoute('POST', '/api/auth/admin/set-role', (req, res) => forwardPluginJson(req, res, '/admin/set-role', { requireAdmin: true }), null, true);
}

export function requestHeaders(req) {
  const headers = new Headers();
  // Never trust forwarded host/origin/IP to choose the auth authority.
  for (const key of ['cookie', 'origin', 'content-type', 'user-agent', 'sec-fetch-site', 'x-csrf-token']) {
    const value = req.headers[key];
    if (typeof value === 'string') headers.set(key, value);
  }
  return headers;
}

export function csrfCookie(value, settings = config) {
  return `_csrf=${value}; Path=/; SameSite=Lax; Max-Age=${value ? day : 0}${settings.IS_PROD ? '; Secure' : ''}`;
}

export function clearAccountCookies(settings = config) {
  const secure = settings.IS_PROD ? '; Secure' : '';
  return [`session_id=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`,
    '__Secure-session_id=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure', csrfCookie('', settings)];
}

export function createAccountAuthRuntime({ database, filename, schemaOptions = authModels, assertReady = assertAuthReady,
  settings = config, databaseHooks, reserveVerification, verificationAvailable, sendVerification }) {
  assertReady(database);
  authOrigin(settings); // Fail before opening a dedicated connection on bad config.
  const authDatabase = createProvisionedAuthDatabase({ filename, connection: filename && filename !== ':memory:' ? undefined : database,
    reserveVerification, verificationAvailable, sendVerification });
  const connection = authDatabase.connection;
  const providerTransport = createProviderTransport({ facebookVersion: settings.AUTH_FACEBOOK_API_VERSION || 'v25.0' });
  const auth = betterAuth(createAccountAuthOptions({ database: authDatabase.database, schemaOptions, settings, databaseHooks,
    passwordHash: authDatabase.passwordHash, transactionalProvisioning: true, policyConnection: database, providerTransport }));
  const activeCallbackStates = new Set();
  return {
    auth, authDatabase,
    async session(req) {
      assertReady(database);
      const result = await auth.api.getSession({ headers: requestHeaders(req), query: { disableCookieCache: true, disableRefresh: true } });
      if (!result) return null;
      const row = database.prepare('SELECT * FROM auth_sessions WHERE id = ? AND user_id = ?').get(result.session.id, result.user.id);
      const user = database.prepare('SELECT * FROM users WHERE id = ?').get(result.user.id);
      const expiry = row ? Date.parse(row.expires_at) : NaN;
      if (!row || !user || row.token !== result.session.token || !Number.isFinite(expiry) || expiry <= Date.now()) return null;
      return { user, session: row };
    },
    async call(req, path, body) {
      // Single-process service CAS before the first await. Never queue a duplicate
      // or split the authority by provider: one state authorizes one callback.
      let callbackKey;
      if (path.startsWith('/callback/')) {
        const states = new URL(req.url, 'http://localhost').searchParams.getAll('state');
        if (states.length !== 1 || !/^[A-Za-z0-9_-]{1,512}$/.test(states[0])) {
          return Response.json({ error: 'AUTH_REQUEST_FAILED' }, { status: 400 });
        }
        callbackKey = crypto.createHash('sha256').update(states[0]).digest('hex');
        if (activeCallbackStates.has(callbackKey) || activeCallbackStates.size >= 2048) {
          return Response.json({ error: 'AUTH_REQUEST_FAILED' }, { status: 400 });
        }
        activeCallbackStates.add(callbackKey);
      }
      try {
      return await providerTransport.runOperation(req.signal, async signal => {
      assertReady(database);
      if (path === '/sign-up/email' && (typeof body?.password !== 'string' || body.password.length < 8 || body.password.length > 1024)) {
        return Response.json({ error: 'AUTH_REQUEST_DENIED' }, { status: 400 });
      }
      if (path === '/sign-in/social') {
        body = { ...body, additionalData: { emberstageProvider: body?.provider } };
      }
      if (path === '/link-social') {
        const current = await auth.api.getSession({ headers: requestHeaders(req), query: { disableCookieCache: true, disableRefresh: true } });
        if (!current) return Response.json({ error: 'AUTH_LINK_SESSION_REQUIRED' }, { status: 401 });
        body = { ...body, additionalData: { emberstageLinkSessionId: current.session.id, emberstageProvider: body?.provider } };
      }
      const headers = requestHeaders(req);
      if (body) headers.set('content-type', 'application/json');
      const query = path.startsWith('/callback/') ? new URL(req.url, 'http://localhost').search : '';
      try {
        const result = await authDatabase.runRequest(path === '/sign-up/email' ? { password: body.password, workspaceName: body.workspaceName } : {}, () =>
          auth.handler(new Request(`${originOf(settings)}/api/auth${path}${query}`, {
            method: body ? 'POST' : req.method, headers, signal, ...(body ? { body: JSON.stringify(body) } : {}),
          })));
        if (result.businessError) {
          const response = Response.json({ error: result.businessError }, {
            status: result.businessError === 'VERIFICATION_EMAIL_RATE_LIMITED' ? 429 : 503 });
          response.emberstageBusinessError = result.businessError;
          return response;
        }
        if (result.response.status >= 400) {
          const response = Response.json({ error: 'AUTH_REQUEST_FAILED' }, { status: result.response.status });
          for (const cookie of result.response.headers.getSetCookie()) response.headers.append('set-cookie', cookie);
          return response;
        }
        result.response.emberstageProvisioned = result.provisioned;
        return result.response;
      } catch { return Response.json({ error: 'AUTH_REQUEST_FAILED' }, { status: 503 }); }
      });
      } finally { if (callbackKey) activeCallbackStates.delete(callbackKey); }
    },
  };
}
