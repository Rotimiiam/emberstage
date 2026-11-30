import assert from 'node:assert/strict';
import { mailer } from '../src/ses-mailer.js';
import { config } from '../src/config.js';

const links = new Map();
mailer.send = async ({ to, link }) => { links.set(to, link); };

// Existing feature fixtures pass through actual confirmation + a fresh login.
// This never changes verification flags directly or adds a runtime bypass.
export async function registerVerified(baseUrl, options) {
  const headers = new Headers(options.headers);
  headers.set('Origin', config.APP_BASE_URL);
  const response = await fetch(`${baseUrl}/api/auth/register`, { ...options, headers });
  if (response.status !== 201) return response;
  const body = await response.json();
  const cookies = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const csrf = /(?:^|; )_csrf=([^;]+)/.exec(cookies)[1];
  const token = new URL(links.get(body.user.email)).hash.split('=')[1];
  const verified = await fetch(`${baseUrl}/api/auth/verify-email`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: config.APP_BASE_URL, Cookie: cookies, 'X-CSRF-Token': csrf },
    body: JSON.stringify({ token })
  });
  assert.equal(verified.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookies } })).status, 401,
    'Confirmation must revoke the pending framework session');
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: config.APP_BASE_URL },
    body: JSON.stringify(JSON.parse(options.body))
  });
  assert.equal(login.status, 200);
  body.user = (await login.json()).user;
  return new Response(JSON.stringify(body), { status: 201, headers: login.headers });
}
