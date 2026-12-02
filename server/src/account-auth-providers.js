// Provider-specific OAuth profile hooks and identity policy. Kept out of
// account-auth.js so the option builder stays small; account-auth.js
// re-exports these so existing importers are unaffected.
import { betterFetch } from '@better-fetch/fetch';
import { decodeJwt } from 'jose';
import { normalizeEmail } from './ses-mailer.js';

const SUBJECT_LIMIT = 255;
const ISSUERS = { facebook: 'https://www.facebook.com', twitch: 'https://id.twitch.tv' };
const KNOWN_EMAIL_SQL = `SELECT u.auth_email FROM auth_accounts a JOIN users u ON u.id=a.user_id
      WHERE a.provider_id=? AND a.account_id=? AND a.issuer=?`;

function isBoundedSubject(subject) {
  return typeof subject === 'string' && subject.length > 0 && subject.length <= SUBJECT_LIMIT;
}

export function googleProfilePolicy(profile) {
  const email = normalizeEmail(profile.email);
  const domain = email?.split('@')[1];
  const hostedDomain = typeof profile.hd === 'string' && profile.hd.toLowerCase() === domain;
  return { email, emailVerified: profile.email_verified === true &&
    (domain === 'gmail.com' || (Boolean(domain) && hostedDomain)) };
}

// Timestamps must be finite, not from the future, recent, and in order.
function googleTimestampsAreFresh(profile, now) {
  if (!Number.isFinite(profile.iat) || !Number.isFinite(profile.exp)) return false;
  if (profile.iat > now + 60 || now - profile.iat > 3600) return false;
  return profile.iat < profile.exp && profile.exp > now;
}

function googleNotBeforeAllows(profile, now) {
  if (profile.nbf === undefined) return true;
  return Number.isFinite(profile.nbf) && profile.nbf <= now;
}

// A multi-audience token must name us explicitly in azp; a single-audience
// token may omit azp but can never name a different party.
function googleAuthorizedParty(profile, clientId) {
  if (Array.isArray(profile.aud) && profile.aud.length > 1) return profile.azp === clientId;
  return profile.azp === undefined || profile.azp === clientId;
}

export function googleUserInfo(clientId) {
  return async tokens => {
    if (!tokens.idToken) return null;
    const profile = decodeJwt(tokens.idToken);
    const now = Date.now() / 1000;
    if (!googleTimestampsAreFresh(profile, now)) return null;
    if (!googleNotBeforeAllows(profile, now)) return null;
    if (!isBoundedSubject(profile.sub)) return null;
    if (!googleAuthorizedParty(profile, clientId)) return null;
    return profile;
  };
}

function twitchTokenIsValid(valid, clientId) {
  if (!valid) return false;
  if (valid.client_id !== clientId) return false;
  if (!isBoundedSubject(valid.user_id)) return false;
  if (!Number.isFinite(valid.expires_in) || valid.expires_in <= 0) return false;
  return Array.isArray(valid.scopes) && valid.scopes.includes('user:read:email');
}

// A present provider email must canonicalise; only an omitted email may fall
// back to the stored identity for the validated subject.
function emailPolicyPermits(rawEmail) {
  if (rawEmail === undefined || rawEmail === null || rawEmail === '') return true;
  return Boolean(normalizeEmail(rawEmail));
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
    if (validation.error || !twitchTokenIsValid(valid, clientId)) return null;
    const result = await fetcher('https://api.twitch.tv/helix/users', {
      ...options, headers: { Authorization: `Bearer ${tokens.accessToken}`, 'Client-Id': clientId },
    });
    const users = result.data?.data;
    if (result.error || !Array.isArray(users) || users.length !== 1 || users[0].id !== valid.user_id) return null;
    if (!emailPolicyPermits(users[0].email)) return null;
    const providerEmail = normalizeEmail(users[0].email);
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

function facebookDebugTokenIsValid(valid, clientId) {
  if (valid?.is_valid !== true) return false;
  if (valid.app_id !== clientId) return false;
  return isBoundedSubject(valid.user_id);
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
    if (validation.error || !facebookDebugTokenIsValid(valid, clientId)) return null;
    const me = new URL(`https://graph.facebook.com/${version}/me`);
    me.searchParams.set('fields', 'id,name,email,picture');
    me.searchParams.set('access_token', tokens.accessToken);
    const result = await fetcher(me.href, options);
    const profile = result.data;
    if (result.error || profile?.id !== valid.user_id) return null;
    if (!emailPolicyPermits(profile.email)) return null;
    const email = normalizeEmail(profile.email) || normalizeEmail(await knownIdentityEmail(valid.user_id));
    return email ? { id: valid.user_id, email, name: profile.name || valid.user_id, emailVerified: false } : null;
  };
}

// Resolve the canonical email of an already-linked identity for a provider
// subject. Only providers whose subject we can bind are eligible.
export function createKnownEmailResolver(policyConnection) {
  return (provider, subject) => {
    const issuer = ISSUERS[provider];
    if (!issuer || !isBoundedSubject(subject)) return null;
    const row = policyConnection?.prepare(KNOWN_EMAIL_SQL).get(provider, subject, issuer);
    return normalizeEmail(row?.auth_email);
  };
}
