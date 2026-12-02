// Provider OAuth transport. Twitch/YouTube/Facebook differ only in endpoint,
// credential names, error shape and payload mapping, so each provider is one
// descriptor and the request flow is shared.
import { config } from './config.js';

const graphBase = () => `https://graph.facebook.com/${config.FACEBOOK_API_VERSION}`;

const EXCHANGE_PROVIDERS = {
  twitch: {
    url: () => 'https://id.twitch.tv/oauth2/token',
    clientId: () => config.TWITCH_CLIENT_ID,
    clientSecret: () => config.TWITCH_CLIENT_SECRET,
    redirectUri: () => config.TWITCH_REDIRECT_URI,
    grantType: 'authorization_code',
    errorMessage: body => body.message,
    fallbackError: 'Twitch token exchange failed'
  },
  youtube: {
    url: () => 'https://oauth2.googleapis.com/token',
    clientId: () => config.YOUTUBE_CLIENT_ID,
    clientSecret: () => config.YOUTUBE_CLIENT_SECRET,
    redirectUri: () => config.YOUTUBE_REDIRECT_URI,
    grantType: 'authorization_code',
    errorMessage: body => body.error?.message,
    fallbackError: 'YouTube token exchange failed'
  },
  facebook: {
    url: () => `${graphBase()}/oauth/access_token`,
    clientId: () => config.FACEBOOK_CLIENT_ID,
    clientSecret: () => config.FACEBOOK_CLIENT_SECRET,
    redirectUri: () => config.FACEBOOK_REDIRECT_URI,
    grantType: null,
    errorMessage: body => body.error?.message,
    fallbackError: 'Facebook token exchange failed'
  }
};

const TARGET_PROVIDERS = {
  twitch: {
    url: () => 'https://api.twitch.tv/helix/users',
    headers: accessToken => ({
      'Authorization': `Bearer ${accessToken}`,
      'Client-Id': config.TWITCH_CLIENT_ID || ''
    }),
    errorMessage: body => body.message,
    fallbackError: 'Failed to fetch Twitch user',
    map: body => (body.data || []).map(u => ({ id: u.id, name: u.display_name }))
  },
  youtube: {
    url: () => 'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    headers: accessToken => ({ 'Authorization': `Bearer ${accessToken}` }),
    errorMessage: body => body.error?.message,
    fallbackError: 'Failed to fetch YouTube channels',
    map: body => (body.items || []).map(item => ({ id: item.id, name: item.snippet.title }))
  },
  facebook: {
    url: () => `${graphBase()}/me/accounts`,
    headers: accessToken => ({ 'Authorization': `Bearer ${accessToken}` }),
    errorMessage: body => body.error?.message,
    fallbackError: 'Failed to fetch Facebook pages',
    map: body => (body.data || []).map(page => ({ id: page.id, name: page.name }))
  }
};

function tokenRequestBody(descriptor, code, verifier) {
  const body = new URLSearchParams();
  body.set('client_id', descriptor.clientId() || '');
  body.set('client_secret', descriptor.clientSecret() || '');
  body.set('code', code);
  if (descriptor.grantType) body.set('grant_type', descriptor.grantType);
  body.set('redirect_uri', descriptor.redirectUri() || '');
  body.set('code_verifier', verifier);
  return body;
}

async function exchangeCode(provider, code, verifier) {
  const descriptor = EXCHANGE_PROVIDERS[provider];
  if (!descriptor) throw new Error('Unsupported exchange provider');
  const response = await fetch(descriptor.url(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenRequestBody(descriptor, code, verifier)
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(descriptor.errorMessage(body) || descriptor.fallbackError);
  }
  return body;
}

async function fetchTargets(provider, accessToken) {
  const descriptor = TARGET_PROVIDERS[provider];
  if (!descriptor) return [];
  const response = await fetch(descriptor.url(), { headers: descriptor.headers(accessToken) });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(descriptor.errorMessage(body) || descriptor.fallbackError);
  }
  return descriptor.map(body);
}

export let providerOAuthClient = { exchangeCode, fetchTargets };
