import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { betterAuth } from 'better-auth';
import { verifyPassword } from 'better-auth/crypto';
import { genericOAuth, admin, twoFactor, magicLink, emailOTP, multiSession, haveIBeenPwned, captcha,
  organization, createAccessControl } from 'better-auth/plugins';
import { getOAuthState, getSessionFromCtx } from 'better-auth/api';
import { betterFetch } from '@better-fetch/fetch';
import { createRemoteJWKSet, customFetch } from 'jose';
import { createProviderTransport } from './provider-transport.js';
import { config } from './config.js';
import { authModels, assertAuthReady, LEGACY_PASSWORD_PREFIX } from './auth-schema.js';
import { createProvisionedAuthDatabase } from './auth-database.js';
import { normalizeEmail, mailer, verificationAvailable } from './ses-mailer.js';
import { installAuthPluginRoutes } from './auth-plugin-routes.js';
import { installOrganizationRoutes } from './organization-routes.js';
import {
  googleProfilePolicy, googleUserInfo, twitchUserInfo, facebookUserInfo,
  stripOAuthTokens, createKnownEmailResolver,
} from './account-auth-providers.js';

export { googleProfilePolicy, googleUserInfo, twitchUserInfo, facebookUserInfo, stripOAuthTokens };

const scrypt = promisify(crypto.scrypt);
const providers = ['google', 'facebook', 'twitch'];
const day = 86_400;
const ACCOUNT_ISSUERS = { credential: 'emberstage', google: 'https://accounts.google.com',
  facebook: 'https://www.facebook.com', twitch: 'https://id.twitch.tv' };
const LINK_SESSION_MAX_AGE = 300_000;
const CALLBACK_STATE_LIMIT = 2048;
const CALLBACK_STATE_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const LOCAL_ORIGIN = 'http://localhost';
export const AUTH_DISABLED_PATHS = [
  '/verify-email', '/send-verification-email', '/get-access-token', '/refresh-token',
  '/account-info', '/update-user', '/update-session', '/change-email', '/change-password',
  '/set-password', '/verify-password', '/delete-user', '/delete-user/callback',
  '/request-password-reset', '/request-password-reset/callback', '/reset-password',
  '/list-accounts', '/list-sessions', '/revoke-session', '/revoke-sessions',
  '/revoke-other-sessions', '/error', '/ok',
];

function legacyHashParts(hash) {
  const [salt, key, extra] = hash.slice(LEGACY_PASSWORD_PREFIX.length).split(':');
  if (extra !== undefined || !/^[a-f0-9]{32}$/i.test(salt || '') || !/^[a-f0-9]{128}$/i.test(key || '')) return null;
  return { salt, key };
}

// Only imported, explicitly tagged hashes use the old algorithm. New hashes are
// exclusively Better Auth's maintained password implementation.
export async function verifyAccountPassword({ hash, password }) {
  if (typeof hash !== 'string' || typeof password !== 'string' || password.length > 1024) return false;
  if (!hash.startsWith(LEGACY_PASSWORD_PREFIX)) return verifyPassword({ hash, password });
  const parts = legacyHashParts(hash);
  if (!parts) return false;
  const derived = await scrypt(password, parts.salt, 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(derived, Buffer.from(parts.key, 'hex'));
}

function originOf(settings) {
  try {
    const url = new URL(settings.APP_BASE_URL);
    if (!isAcceptableOrigin(url, settings)) return null;
    return url.origin;
  } catch { return null; }
}

function isLocalDevelopmentOrigin(url, settings) {
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return !settings.IS_PROD && url.protocol === 'http:' && localHost;
}

function hasCleanPath(url) {
  return url.pathname === '/' && !url.search && !url.hash;
}

function isAcceptableOrigin(url, settings) {
  if (!isLocalDevelopmentOrigin(url, settings) && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  return hasCleanPath(url);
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

function facebookApiVersion(settings) {
  const version = settings.AUTH_FACEBOOK_API_VERSION || 'v25.0';
  if (!/^v\d{1,3}\.0$/.test(version)) throw new Error('AUTH_CONFIGURATION_REQUIRED');
  return version;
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

function googleProviderConfig({ google, transport }) {
  return {
    ...google, providerId: 'google', pkce: true,
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scopes: ['openid', 'email', 'profile'], accountSubject: ({ profile }) => profile.sub,
    getToken: transport.getToken({ ...google, providerId: 'google', tokenUrl: 'https://oauth2.googleapis.com/token', pkce: true }),
    // Generic OAuth verifies signature/claims/nonce BEFORE this supported
    // profile hook. Refuse the otherwise allowed missing-ID-token userinfo
    // fallback; decode only with the maintained library after that boundary.
    getUserInfo: googleUserInfo(google.clientId),
    mapProfileToUser: googleProfilePolicy,
  };
}

function twitchProviderConfig({ twitch, transport, fetcher, knownEmail }) {
  return {
    ...twitch, providerId: 'twitch', pkce: true,
    authorizationUrl: 'https://id.twitch.tv/oauth2/authorize',
    tokenUrl: 'https://id.twitch.tv/oauth2/token',
    getToken: transport.getToken({ ...twitch, providerId: 'twitch', tokenUrl: 'https://id.twitch.tv/oauth2/token', pkce: true }),
    scopes: ['user:read:email'],
    getUserInfo: twitchUserInfo(twitch.clientId, fetcher, subject => knownEmail('twitch', subject)),
  };
}

function facebookProviderConfig({ facebook, version, transport, fetcher, knownEmail }) {
  return {
    ...facebook, providerId: 'facebook', pkce: false,
    authorizationUrl: `https://www.facebook.com/${version}/dialog/oauth`,
    tokenUrl: `https://graph.facebook.com/${version}/oauth/access_token`,
    scopes: ['email', 'public_profile'],
    getToken: transport.getToken({ ...facebook, providerId: 'facebook',
      tokenUrl: `https://graph.facebook.com/${version}/oauth/access_token`, pkce: false }),
    getUserInfo: facebookUserInfo(facebook.clientId, facebook.clientSecret, version, fetcher,
      subject => knownEmail('facebook', subject)),
  };
}

function buildGenericOAuthProviders({ google, facebook, twitch, version, transport, fetcher, knownEmail }) {
  return [
    ...(google ? [googleProviderConfig({ google, transport })] : []),
    ...(twitch ? [twitchProviderConfig({ twitch, transport, fetcher, knownEmail })] : []),
    ...(facebook ? [facebookProviderConfig({ facebook, version, transport, fetcher, knownEmail })] : []),
  ];
}

function providerVerificationPlugin({ google, transport }) {
  return {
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
  };
}

function createMagicLinkSender({ sendEmail }) {
  return async ({ email, url }) => {
    if (!verificationAvailable()) throw new Error('VERIFICATION_EMAIL_UNAVAILABLE');
    await sendEmail({
      to: email,
      link: url,
      subject: 'Sign in to Emberstage',
      text: `Sign in to your Emberstage account:\n\n${url}\n\nThis link expires shortly. If you did not request this, ignore this email.`
    });
  };
}

function createOtpSender({ sendEmail, origin }) {
  return async ({ email, otp, type }) => {
    if (!verificationAvailable()) throw new Error('VERIFICATION_EMAIL_UNAVAILABLE');
    await sendEmail({
      to: email,
      link: `${origin}/app#otp=${encodeURIComponent(otp)}`,
      subject: 'Your Emberstage verification code',
      text: `Your Emberstage verification code (${type}): ${otp}\n\nIf you did not request this, ignore this email.`
    });
  };
}

function twoFactorPlugin() {
  return twoFactor({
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
  });
}

function turnstileConfigured(settings) {
  return Boolean(settings.TURNSTILE_SECRET_KEY && settings.TURNSTILE_SITE_KEY);
}

function buildAuthPlugins({ genericProviders, google, transport, settings, origin, sendEmail }) {
  return [
    ...(genericProviders.length ? [
      genericOAuth({ config: genericProviders }),
      providerVerificationPlugin({ google, transport }),
    ] : []),
    admin({ defaultRole: 'user', adminRoles: ['admin'] }),
    twoFactorPlugin(),
    magicLink({ sendMagicLink: createMagicLinkSender({ sendEmail }) }),
    emailOTP({ sendVerificationOTP: createOtpSender({ sendEmail, origin }) }),
    multiSession({ maximumSessions: 5 }),
    ...(settings.AUTH_HIBP_ENABLED ? [haveIBeenPwned()] : []),
    ...(turnstileConfigured(settings)
      ? [captcha({ provider: 'cloudflare-turnstile', secretKey: settings.TURNSTILE_SECRET_KEY })] : []),
    organizationPlugin({ settings, origin }),
  ];
}

// Workspace membership roles are the existing application roles. The plugin
// must never introduce its own owner/admin/member defaults: memberships.role is
// constrained to these three values and workspaces are provisioned atomically
// by our own signup transaction, so public organization creation stays closed.
const workspaceAccess = createAccessControl({
  workspace: ['read', 'update'],
  member: ['read', 'create', 'update', 'delete'],
  invitation: ['create', 'cancel'],
  billing: ['read', 'manage'],
  device: ['read', 'manage'],
  stream: ['read', 'manage'],
});
const workspaceRoles = {
  owner: workspaceAccess.newRole({
    workspace: ['read', 'update'], member: ['read', 'create', 'update', 'delete'],
    invitation: ['create', 'cancel'], billing: ['read', 'manage'],
    device: ['read', 'manage'], stream: ['read', 'manage'],
  }),
  operator: workspaceAccess.newRole({
    workspace: ['read'], member: ['read'], device: ['read', 'manage'], stream: ['read', 'manage'],
  }),
  finance: workspaceAccess.newRole({
    workspace: ['read'], member: ['read'], billing: ['read', 'manage'],
  }),
};

function organizationPlugin({ settings, origin }) {
  return organization({
    ac: workspaceAccess,
    roles: workspaceRoles,
    creatorRole: 'owner',
    allowUserToCreateOrganization: false,
    invitationExpiresIn: 60 * 60 * 24 * 7,
    schema: {
      organization: { modelName: 'workspaces', fields: { createdAt: 'created_at' } },
      member: { modelName: 'memberships', fields: {
        organizationId: 'workspace_id', userId: 'user_id', createdAt: 'created_at',
      } },
      invitation: { modelName: 'auth_invitation', fields: {
        organizationId: 'workspace_id', inviterId: 'inviter_id',
        expiresAt: 'expires_at', createdAt: 'created_at',
      } },
      session: { fields: { activeOrganizationId: 'active_organization_id' } },
    },
    async sendInvitationEmail(data) {
      await sendEmail({
        to: data.email,
        subject: `You are invited to ${data.organization.name} on Emberstage`,
        text: `${data.inviter.user.name || data.inviter.user.email} invited you to join `
          + `${data.organization.name} on Emberstage.\n\n`
          + `Open ${origin}/app#invite=${encodeURIComponent(data.id)} to accept the invitation. `
          + `The invitation expires in seven days.`,
      });
    },
  });
}

async function createUserWithLegacyFields({ data, context, databaseHooks, transactionalProvisioning }) {
  const base = { ...data, legacyEmail: data.email, legacyPasswordHash: '', hasPassword: 0,
    verificationRequired: 1, verifiedAt: data.emailVerified === true ? new Date() : null };
  if (databaseHooks.user?.create?.before) return databaseHooks.user.create.before(base, context);
  if (!transactionalProvisioning) throw new Error('AUTH_PROVISIONING_REQUIRED');
  return { data: base };
}

async function accountCreateHook(data) {
  if (!ACCOUNT_ISSUERS[data.providerId]) throw new Error('AUTH_PROVIDER_DENIED');
  return stripOAuthTokens({ ...data, issuer: ACCOUNT_ISSUERS[data.providerId] });
}

async function sessionCreateHook(data) {
  return { data: { ...data, csrfSecret: crypto.randomBytes(32).toString('hex') } };
}

function buildDatabaseHooks({ databaseHooks, transactionalProvisioning }) {
  return {
    ...databaseHooks,
    user: { ...databaseHooks.user,
      create: { ...databaseHooks.user?.create, before: (data, context) =>
        createUserWithLegacyFields({ data, context, databaseHooks, transactionalProvisioning }) } },
    account: { ...databaseHooks.account,
      create: { ...databaseHooks.account?.create, before: accountCreateHook },
      update: { ...databaseHooks.account?.update, before: stripOAuthTokens } },
    session: { ...databaseHooks.session,
      create: { ...databaseHooks.session?.create, before: sessionCreateHook } },
  };
}

function localAccountAllowsLink(policyConnection, userId) {
  const local = policyConnection?.prepare('SELECT email_verification_required,email_verified_at FROM users WHERE id=?')
    .get(userId);
  if (!local) return false;
  return local.email_verification_required !== 1 || Boolean(local.email_verified_at);
}

// The library state is already validated/consumed before this policy runs.
// BA checks the initiating session is live; our stricter policy also requires
// that exact recent signed session on the callback request.
async function linkSessionIsBound(user, context, policyConnection) {
  const state = await getOAuthState();
  const current = await getSessionFromCtx(context);
  if (!state?.emberstageLinkSessionId || !current) return false;
  if (current.session.id !== state.emberstageLinkSessionId) return false;
  if (current.user.id !== user.id) return false;
  if (!localAccountAllowsLink(policyConnection, current.user.id)) return false;
  const age = Date.now() - current.session.createdAt.getTime();
  return Number.isFinite(age) && age >= 0 && age <= LINK_SESSION_MAX_AGE;
}

function createLinkAccountPolicy(policyConnection) {
  return async ({ user, source }, context) => {
    if (source.action !== 'link-account') return;
    if (await linkSessionIsBound(user, context, policyConnection)) return;
    return { error: 'AUTH_LINK_SESSION_REQUIRED' };
  };
}

function buildUserOptions({ schemaOptions, policyConnection }) {
  return {
    ...schemaOptions.user,
    // This non-input compatibility field is supplied in create.before, not by
    // callers. Physical NOT NULL and the mandatory create hook still enforce it.
    additionalFields: schemaOptions.user.additionalFields,
    validateUserInfo: createLinkAccountPolicy(policyConnection),
  };
}

function buildEmailAndPasswordOptions({ passwordHash }) {
  return { enabled: true, minPasswordLength: 8, maxPasswordLength: 1024, requireEmailVerification: false,
    password: { verify: verifyAccountPassword, ...(passwordHash ? { hash: passwordHash } : {}) } };
}

function buildSessionOptions(schemaOptions) {
  return { ...schemaOptions.session, expiresIn: day, freshAge: 300, disableSessionRefresh: true,
    cookieCache: { enabled: false }, storeSessionInDatabase: true,
    additionalFields: { ...schemaOptions.session?.additionalFields,
      csrfSecret: { type: 'string', required: true, input: false, returned: false, fieldName: 'csrf_secret' } } };
}

function buildAccountOptions(schemaOptions) {
  return { ...schemaOptions.account, updateAccountOnSignIn: true, storeAccountCookie: false,
    storeStateStrategy: 'database', skipStateCookieCheck: false,
    accountLinking: { enabled: true, disableImplicitLinking: true, allowUnlinkingAll: false,
      trustedProviders: providers, allowDifferentEmails: true, updateUserInfoOnLink: false } };
}

function generateAuthId({ model }) {
  const prefix = model === 'user' ? 'u_' : 'a_';
  return `${prefix}${crypto.randomBytes(24).toString('hex')}`;
}

function buildAdvancedOptions(settings) {
  return { useSecureCookies: settings.IS_PROD, database: { generateId: generateAuthId },
    cookies: { session_token: { name: 'session_id', attributes: { httpOnly: true, sameSite: 'lax', path: '/' } } } };
}

export function createAccountAuthOptions({ database, schemaOptions = authModels, settings = config, databaseHooks = {},
  passwordHash, transactionalProvisioning = false, policyConnection, providerTransport, sendEmail = mailer.send }) {
  const origin = authOrigin(settings);
  const google = providerSettings('google', settings);
  const facebook = providerSettings('facebook', settings);
  const twitch = providerSettings('twitch', settings);
  const version = facebookApiVersion(settings);
  const transport = providerTransport || createProviderTransport({ facebookVersion: version });
  const fetcher = (url, options) => betterFetch(url, { ...options, customFetchImpl: transport.fetch });
  const knownEmail = createKnownEmailResolver(policyConnection);
  const genericProviders = buildGenericOAuthProviders({ google, facebook, twitch, version, transport, fetcher, knownEmail });
  return {
    ...schemaOptions, database, baseURL: origin, basePath: '/api/auth', secret: settings.AUTH_SECRET,
    trustedOrigins: [origin], telemetry: { enabled: false }, logger: { disabled: true },
    // Rethrow non-API errors past better-call's unconditional console.error.
    // The bounded runtime call catches them and returns only a fixed marker.
    onAPIError: { throw: true, errorURL: `${origin}/api/auth/failure` },
    disabledPaths: AUTH_DISABLED_PATHS,
    user: buildUserOptions({ schemaOptions, policyConnection }),
    emailAndPassword: buildEmailAndPasswordOptions({ passwordHash }),
    emailVerification: { sendOnSignUp: false, sendOnSignIn: false, autoSignInAfterVerification: false },
    session: buildSessionOptions(schemaOptions),
    account: buildAccountOptions(schemaOptions),
    advanced: buildAdvancedOptions(settings),
    socialProviders: {},
    plugins: buildAuthPlugins({ genericProviders, google, transport, settings, origin, sendEmail }),
    experimental: { instrumentation: { enabled: false } },
    databaseHooks: buildDatabaseHooks({ databaseHooks, transactionalProvisioning }),
  };
}

function admitRequest(limits, req) {
  const now = Date.now();
  for (const [key, value] of limits) if (value.until <= now) limits.delete(key);
  const key = req.socket?.remoteAddress || 'unknown';
  if (!limits.has(key) && limits.size >= 2048) return false;
  const value = limits.get(key) || { until: now + 60_000, hits: 0 };
  limits.set(key, value);
  return ++value.hits <= 20;
}

function originAllowedFor(settings, req, requireOrigin = false) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (req.headers.origin) return req.headers.origin === originOf(settings);
  return !requireOrigin;
}

function sendRedirect(res, location, cookies = []) {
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

function isRecentSession(session) {
  const age = Date.now() - Date.parse(session?.created_at);
  return Number.isFinite(age) && age >= 0 && age <= LINK_SESSION_MAX_AGE;
}

function createAuthRouteContext({ addRoute, json, readBody, getRuntime, database, authUser, settings = config }) {
  const limits = new Map();
  return {
    addRoute, json, readBody, getRuntime, database, authUser, settings,
    admit: req => admitRequest(limits, req),
    originAllowed: (req, requireOrigin = false) => originAllowedFor(settings, req, requireOrigin),
    redirect: sendRedirect,
    error: (res, status = 400) => json(res, { error: 'AUTH_REQUEST_FAILED' }, status),
    recent: isRecentSession,
    resultSession,
  };
}

function passwordIsAcceptable(password, route) {
  if (typeof password !== 'string' || !password.length || password.length > 1024) return false;
  return route !== 'register' || password.length >= 8;
}

function registerWorkspaceName(payload) {
  const workspaceName = typeof payload.workspaceName === 'string' ? payload.workspaceName.trim() : '';
  return workspaceName.length > 0 && workspaceName.length <= 128 ? workspaceName : null;
}

function emailCredentials(payload, route) {
  const email = normalizeEmail(payload?.email);
  if (!email || !passwordIsAcceptable(payload.password, route)) return null;
  if (route !== 'register') return { email, password: payload.password, rememberMe: true };
  const workspaceName = registerWorkspaceName(payload);
  if (!workspaceName) return null;
  return { email, password: payload.password, name: email.split('@')[0], workspaceName, rememberMe: true };
}

function emailFailureStatus(route, status) {
  if (status >= 500) return 503;
  if (route !== 'register') return status;
  return [401, 403, 429].includes(status) ? status : 400;
}

function emailAuthFailure(context, res, route, response) {
  const business = response.emberstageBusinessError;
  if (['VERIFICATION_EMAIL_UNAVAILABLE', 'VERIFICATION_EMAIL_RATE_LIMITED'].includes(business)) {
    return context.json(res, { error: business }, response.status);
  }
  return context.error(res, emailFailureStatus(route, response.status));
}

async function twoFactorChallenge(response) {
  const body = await response.clone().json().catch(() => ({}));
  if (body?.twoFactorRedirect !== true) return null;
  const methods = Array.isArray(body.twoFactorMethods)
    ? body.twoFactorMethods.filter(item => typeof item === 'string' && item.length <= 32) : [];
  return { twoFactorRequired: true, methods: methods.length ? methods : ['totp'] };
}

function registerWorkspace(database, userId) {
  return database.prepare(`SELECT w.id,w.name FROM workspaces w
    JOIN memberships m ON m.workspace_id=w.id WHERE m.user_id=? AND m.role='owner' LIMIT 1`).get(userId);
}

function emailSuccessBody(context, session, workspace, response) {
  const provisioned = response.emberstageProvisioned?.[0];
  const verification = provisioned
    ? { verificationEmailSent: provisioned.verificationEmailSent ?? true,
        ...(provisioned.verificationEmailSent === false ? { message: 'VERIFICATION_EMAIL_SEND_FAILED' } : {}) }
    : {};
  return { success: true, user: context.authUser(session.user), ...(workspace ? { workspace } : {}), ...verification };
}

async function completeEmailAuth(context, { route, req, res, response, runtime }) {
  const session = await context.resultSession(runtime, req, response);
  if (!session) return context.error(res, 503);
  res.setHeader('Set-Cookie',
    [...response.headers.getSetCookie(), csrfCookie(session.session.csrf_secret, context.settings)]);
  const workspace = route === 'register' ? registerWorkspace(context.database, session.user.id) : null;
  return context.json(res, emailSuccessBody(context, session, workspace, response), route === 'register' ? 201 : 200);
}

function emailAuthDenied(context, route, req, res) {
  if (!originOf(context.settings)) {
    context.json(res, { error: route === 'register' ? 'VERIFICATION_EMAIL_UNAVAILABLE' : 'AUTH_REQUEST_FAILED' }, 503);
    return true;
  }
  if (!context.originAllowed(req, true)) {
    context.json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
    return true;
  }
  if (!context.admit(req)) {
    context.json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
    return true;
  }
  if (req.prevalidatedWebSession) {
    context.json(res, { error: 'AUTH_SIGNOUT_REQUIRED' }, 409);
    return true;
  }
  return false;
}

async function handleEmailAuth(context, { route, path, req, res }) {
  if (emailAuthDenied(context, route, req, res)) return;
  try {
    const credentials = emailCredentials(JSON.parse(await context.readBody(req)), route);
    if (!credentials) return context.error(res);
    const runtime = context.getRuntime();
    const response = await runtime.call(req, path, credentials);
    if (!response.ok) return emailAuthFailure(context, res, route, response);
    if (route === 'login') {
      const challenge = await twoFactorChallenge(response);
      if (challenge) return context.json(res, challenge, 200);
    }
    return completeEmailAuth(context, { route, req, res, response, runtime });
  } catch (caught) { return context.error(res, caught instanceof SyntaxError ? 400 : 503); }
}

function installEmailAuthRoutes(context) {
  for (const [route, path] of [['register', '/sign-up/email'], ['login', '/sign-in/email']]) {
    context.addRoute('POST', `/api/auth/${route}`, (req, res) => handleEmailAuth(context, { route, path, req, res }), null, false);
  }
}

function installLogoutRoute(context) {
  context.addRoute('POST', '/api/auth/logout', async (req, res) => {
    try {
      const response = await context.getRuntime().call(req, '/sign-out', {});
      if (!response.ok) return context.error(res, 503);
      res.setHeader('Set-Cookie', [...response.headers.getSetCookie(), ...clearAccountCookies(context.settings)]);
      return context.json(res, { success: true });
    } catch { return context.error(res, 503); }
  });
}

function providerIntent(req) {
  const query = new URL(req.url, LOCAL_ORIGIN).searchParams;
  const intent = query.get('intent') || 'signin';
  if (!['signin', 'signup'].includes(intent)) return null;
  return query.getAll('intent').length > 1 ? null : intent;
}

async function startProviderAuth(context, provider, req, res) {
  if (!providerSettings(provider, context.settings)) {
    return context.json(res, { error: 'AUTH_PROVIDER_UNAVAILABLE' }, 503);
  }
  if (!context.originAllowed(req)) return context.json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
  if (!context.admit(req)) return context.json(res, { error: 'AUTH_RATE_LIMITED' }, 429);
  if (req.headers.authorization || req.prevalidatedWebSession) {
    return context.json(res, { error: 'AUTH_SIGNOUT_REQUIRED' }, 409);
  }
  const intent = providerIntent(req);
  if (!intent) return context.error(res);
  try {
    const origin = originOf(context.settings);
    // Navigation GETs normally omit Origin. The external origin/fetch-site
    // gates above passed; this server-owned framework POST uses our origin.
    const internalRequest = { ...req, headers: { ...req.headers, origin } };
    const response = await context.getRuntime().call(internalRequest, '/sign-in/social', { provider,
      requestSignUp: intent === 'signup',
      callbackURL: `${origin}/app`, errorCallbackURL: `${origin}/api/auth/failure`, disableRedirect: true });
    if (!response.ok) return context.error(res, 503);
    const body = await response.json();
    if (typeof body.url !== 'string') return context.error(res, 503);
    return context.redirect(res, body.url, response.headers.getSetCookie());
  } catch { return context.error(res, 503); }
}

async function finishProviderAuth(context, provider, req, res) {
  if (req.prevalidatedWebSession && !context.recent(req.prevalidatedWebSession.session)) {
    return context.redirect(res, '/app?error=AUTH_RECENT_LOGIN_REQUIRED');
  }
  try {
    const runtime = context.getRuntime();
    const response = await runtime.call(req, `/callback/${provider}`);
    const location = response.headers.get('location');
    if (response.status !== 302 || location !== `${originOf(context.settings)}/app`) {
      return context.redirect(res, '/app?error=AUTH_PROVIDER_FAILED', response.headers.getSetCookie());
    }
    const session = await context.resultSession(runtime, req, response);
    if (!session) return context.redirect(res, '/app?error=AUTH_PROVIDER_FAILED');
    const failedMail = response.emberstageProvisioned?.some(item => item.verificationEmailSent === false);
    return context.redirect(res, failedMail ? '/app?error=VERIFICATION_EMAIL_SEND_FAILED' : '/app',
      [...response.headers.getSetCookie(), csrfCookie(session.session.csrf_secret, context.settings)]);
  } catch { return context.redirect(res, '/app?error=AUTH_PROVIDER_FAILED'); }
}

async function startProviderLink(context, provider, req, res) {
  if (!context.originAllowed(req, true)) return context.json(res, { error: 'AUTH_REQUEST_DENIED' }, 403);
  if (!providerSettings(provider, context.settings)) {
    return context.json(res, { error: 'AUTH_PROVIDER_UNAVAILABLE' }, 503);
  }
  if (!context.recent(req.authContext.session)) {
    return context.json(res, { error: 'AUTH_RECENT_LOGIN_REQUIRED' }, 403);
  }
  try {
    const origin = originOf(context.settings);
    const response = await context.getRuntime().call(req, '/link-social', { provider,
      callbackURL: `${origin}/app`, errorCallbackURL: `${origin}/api/auth/failure`, disableRedirect: true });
    if (!response.ok) return context.error(res, response.status >= 500 ? 503 : response.status);
    const body = await response.json();
    res.setHeader('Set-Cookie', response.headers.getSetCookie());
    return context.json(res, { success: true, url: body.url });
  } catch { return context.error(res, 503); }
}

// A code rollback must not silently revive a revoked imported identity.
function hasHistoricalIdentity(database, userId, provider) {
  if (database.prepare('SELECT 1 FROM account_identities WHERE user_id=? AND provider=?').get(userId, provider)) return true;
  return provider === 'google' &&
    Boolean(database.prepare('SELECT 1 FROM google_identities WHERE user_id=?').get(userId));
}

async function unlinkProvider(context, provider, req, res) {
  if (!context.originAllowed(req, true) || !context.recent(req.authContext.session)) {
    return context.json(res, { error: 'AUTH_RECENT_LOGIN_REQUIRED' }, 403);
  }
  if (hasHistoricalIdentity(context.database, req.authContext.user.id, provider)) {
    return context.json(res, { error: 'AUTH_LEGACY_UNLINK_UNAVAILABLE' }, 409);
  }
  try {
    const response = await context.getRuntime().call(req, '/unlink-account', { providerId: provider });
    if (!response.ok) return context.error(res, response.status >= 500 ? 503 : response.status);
    return context.json(res, { success: true });
  } catch { return context.error(res, 503); }
}

function installProviderRoutes(context, provider) {
  context.addRoute('GET', `/api/auth/${provider}/start`,
    (req, res) => startProviderAuth(context, provider, req, res), null, false);
  context.addRoute('GET', `/api/auth/callback/${provider}`,
    (req, res) => finishProviderAuth(context, provider, req, res), null, false);
  context.addRoute('POST', `/api/auth/${provider}/link/start`,
    (req, res) => startProviderLink(context, provider, req, res));
  context.addRoute('POST', `/api/auth/${provider}/unlink`,
    (req, res) => unlinkProvider(context, provider, req, res));
}

export function installAccountAuth(options) {
  const context = createAuthRouteContext(options);
  installEmailAuthRoutes(context);
  installLogoutRoute(context);
  for (const provider of providers) installProviderRoutes(context, provider);
  context.addRoute('GET', '/api/auth/failure',
    (req, res) => sendRedirect(res, '/app?error=AUTH_PROVIDER_FAILED'), null, false);

  installAuthPluginRoutes({ addRoute: context.addRoute, json: context.json, error: context.error,
    redirect: context.redirect, originOf, originAllowed: context.originAllowed, admit: context.admit,
    readBody: context.readBody, getRuntime: context.getRuntime, resultSession: context.resultSession,
    csrfCookie, settings: context.settings });

  installOrganizationRoutes({ addRoute: context.addRoute, json: context.json, error: context.error,
    originOf, originAllowed: context.originAllowed, admit: context.admit,
    readBody: context.readBody, getRuntime: context.getRuntime, settings: context.settings });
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
    `__Secure-session_id=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`, csrfCookie('', settings)];
}

function failedRequest(status) {
  return Response.json({ error: 'AUTH_REQUEST_FAILED' }, { status });
}

function isLiveSessionRow(row, user, session) {
  if (!row || !user) return false;
  if (row.token !== session.token) return false;
  const expiry = Date.parse(row.expires_at);
  return Number.isFinite(expiry) && expiry > Date.now();
}

async function loadRuntimeSession({ auth, database, assertReady }, req) {
  assertReady(database);
  const result = await auth.api.getSession({ headers: requestHeaders(req), query: { disableCookieCache: true, disableRefresh: true } });
  if (!result) return null;
  const row = database.prepare('SELECT * FROM auth_sessions WHERE id = ? AND user_id = ?').get(result.session.id, result.user.id);
  const user = database.prepare('SELECT * FROM users WHERE id = ?').get(result.user.id);
  if (!isLiveSessionRow(row, user, result.session)) return null;
  return { user, session: row };
}

// Single-process service CAS before the first await. Never queue a duplicate
// or split the authority by provider: one state authorizes one callback.
function claimCallbackState(path, url, activeStates) {
  if (!path.startsWith('/callback/')) return { key: null };
  const states = new URL(url, LOCAL_ORIGIN).searchParams.getAll('state');
  if (states.length !== 1 || !CALLBACK_STATE_PATTERN.test(states[0])) return { rejected: true };
  const key = crypto.createHash('sha256').update(states[0]).digest('hex');
  if (activeStates.has(key) || activeStates.size >= CALLBACK_STATE_LIMIT) return { rejected: true };
  activeStates.add(key);
  return { key };
}

function rejectWeakSignUpPassword(path, body) {
  if (path !== '/sign-up/email') return null;
  if (typeof body?.password !== 'string') return failedRequest(400);
  return body.password.length < 8 || body.password.length > 1024 ? failedRequest(400) : null;
}

function linkSessionResponse() {
  return Response.json({ error: 'AUTH_LINK_SESSION_REQUIRED' }, { status: 401 });
}

async function prepareInternalAuthBody({ path, body, req, auth }) {
  if (path === '/sign-in/social') {
    return { body: { ...body, additionalData: { emberstageProvider: body?.provider } } };
  }
  if (path !== '/link-social') return { body };
  const current = await auth.api.getSession({
    headers: requestHeaders(req), query: { disableCookieCache: true, disableRefresh: true } });
  if (!current) return { response: linkSessionResponse() };
  return { body: { ...body, additionalData: { emberstageLinkSessionId: current.session.id,
    emberstageProvider: body?.provider } } };
}

function formatAuthCallResult(result) {
  if (result.businessError) {
    const response = Response.json({ error: result.businessError }, {
      status: result.businessError === 'VERIFICATION_EMAIL_RATE_LIMITED' ? 429 : 503 });
    response.emberstageBusinessError = result.businessError;
    return response;
  }
  if (result.response.status >= 400) {
    const response = failedRequest(result.response.status);
    for (const cookie of result.response.headers.getSetCookie()) response.headers.append('set-cookie', cookie);
    return response;
  }
  result.response.emberstageProvisioned = result.provisioned;
  return result.response;
}

function requestContextFor(path, body) {
  return path === '/sign-up/email' ? { password: body.password, workspaceName: body.workspaceName } : {};
}

function createAuthDispatcher({ database, assertReady, auth, authDatabase, settings }) {
  return async function dispatchAuthRequest(req, path, body, signal) {
    assertReady(database);
    const rejected = rejectWeakSignUpPassword(path, body);
    if (rejected) return rejected;
    const prepared = await prepareInternalAuthBody({ path, body, req, auth });
    if (prepared.response) return prepared.response;
    const headers = requestHeaders(req);
    if (prepared.body) headers.set('content-type', 'application/json');
    const query = path.startsWith('/callback/') ? new URL(req.url, LOCAL_ORIGIN).search : '';
    try {
      const result = await authDatabase.runRequest(requestContextFor(path, prepared.body), () =>
        auth.handler(new Request(`${originOf(settings)}/api/auth${path}${query}`, {
          method: prepared.body ? 'POST' : req.method, headers, signal,
          ...(prepared.body ? { body: JSON.stringify(prepared.body) } : {}),
        })));
      return formatAuthCallResult(result);
    } catch { return failedRequest(503); }
  };
}

export function createAccountAuthRuntime({ database, filename, schemaOptions = authModels, assertReady = assertAuthReady,
  settings = config, databaseHooks, reserveVerification, verificationAvailable, sendVerification }) {
  assertReady(database);
  authOrigin(settings); // Fail before opening a dedicated connection on bad config.
  const authDatabase = createProvisionedAuthDatabase({ filename, connection: filename && filename !== ':memory:' ? undefined : database,
    reserveVerification, verificationAvailable, sendVerification });
  const providerTransport = createProviderTransport({ facebookVersion: facebookApiVersion(settings) });
  const auth = betterAuth(createAccountAuthOptions({ database: authDatabase.database, schemaOptions, settings, databaseHooks,
    passwordHash: authDatabase.passwordHash, transactionalProvisioning: true, policyConnection: database, providerTransport }));
  const activeCallbackStates = new Set();
  const dispatch = createAuthDispatcher({ database, assertReady, auth, authDatabase, settings });
  return {
    auth, authDatabase,
    async session(req) {
      return loadRuntimeSession({ auth, database, assertReady }, req);
    },
    async call(req, path, body) {
      const claim = claimCallbackState(path, req.url, activeCallbackStates);
      if (claim.rejected) return failedRequest(400);
      try {
        return await providerTransport.runOperation(req.signal, signal => dispatch(req, path, body, signal));
      } finally { if (claim.key) activeCallbackStates.delete(claim.key); }
    },
  };
}
