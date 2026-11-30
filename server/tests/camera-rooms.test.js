import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { serialize, deserialize } from 'node:v8';
import { CameraRooms, cameraSecurity, guestCameraSecurity, installCameraRoutes } from '../src/camera-rooms.js';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = ':memory:';
process.env.ENCRYPTION_SECRET = 'synthetic-camera-test-secret-not-a-real-credential';
process.env.FAKE_WORKERS = 'true';
process.env.APP_BASE_URL = 'https://camera.example';
process.env.CAMERA_ROOMS_ENABLED = 'true';
const { handleRequest } = await import('../src/server.js');
const database = await import('../src/db.js');
database.initDatabase();
const fingerprint = Array(32).fill('AB').join(':');
const otherFingerprint = Array(32).fill('CD').join(':');
const sdp = fp => `v=0\r\na=fingerprint:sha-256 ${fp}\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n`;
const device = { id: 'synthetic-camera-device', workspace_id: 'synthetic-camera-workspace', status: 'active' };
const deviceToken = 'synthetic-device-token';
const now = new Date().toISOString(), expires = new Date(Date.now() + 3600000).toISOString();
database.run("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'Synthetic', ?)", [device.workspace_id, now]);
// This is a legacy-policy owner, not an unsigned web-session fixture. A real
// workspace always has its owner; device authority must retain that policy.
database.run(`INSERT INTO users(id,email,password_hash,has_password,created_at,auth_name,auth_email,auth_updated_at)
  VALUES ('synthetic-camera-owner','owner@camera.invalid','',0,?,'Synthetic owner','owner@camera.invalid',?)`, [now, now]);
database.run("INSERT INTO memberships(workspace_id,user_id,role) VALUES (?,'synthetic-camera-owner','owner')", [device.workspace_id]);
database.run("INSERT INTO devices (id,workspace_id,name,status,created_at) VALUES (?,?,'Synthetic','active',?)", [device.id, device.workspace_id, now]);
database.run('INSERT INTO device_sessions (id,device_id,refresh_token_hash,expires_at,refresh_token_expires_at,created_at) VALUES (?,?,?,?,?,?)',
  [crypto.createHash('sha256').update(deviceToken).digest('hex'), device.id, 'synthetic-refresh-hash', expires, expires, now]);

function fixture(options) {
  const store = new CameraRooms(options);
  const created = store.create(device, 'https://camera.example').room;
  return { store, created, room: store.get(created.id) };
}
function approved() { const f = fixture(); f.claim = f.store.claim(f.room, fingerprint); f.store.approve(f.room, f.claim); return f; }
function rejects(fn, marker) { assert.throws(fn, error => error.message === marker); }
async function request(url, { method = 'GET', body, headers = {}, native = false, peer = '192.0.2.1', handler = handleRequest, beforeBodyRead } = {}) {
  const chunks = body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)];
  const req = Readable.from(beforeBodyRead ? (async function* () { beforeBodyRead(); yield* chunks; })() : chunks);
  req.url = url; req.method = method;
  req.headers = { host: 'camera.example', origin: 'https://camera.example', ...headers };
  req.socket = { encrypted: !native, remoteAddress: peer };
  const res = { headers: {}, status: 0, body: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, headers = {}) { this.status = status; for (const [k, v] of Object.entries(headers)) this.setHeader(k, v); },
    end(body = '') { this.body = String(body); this.bodyBytes = Buffer.from(body); } };
  await handler(req, res);
  return { ...res, data: res.headers['content-type']?.includes('json') ? JSON.parse(res.body) : null };
}
const auth = { authorization: `Bearer ${deviceToken}` };

test('pending owner cannot use an existing device token for camera admission', async () => {
  database.run("UPDATE users SET email_verification_required=1 WHERE id='synthetic-camera-owner'");
  try {
    const response = await request('/api/device/camera-rooms', { method: 'POST', headers: auth, body: {} });
    assert.equal(response.status, 403);
    assert.equal(response.data.error, 'CAMERA_REQUEST_DENIED');
  } finally {
    database.run("UPDATE users SET email_verification_required=0 WHERE id='synthetic-camera-owner'");
  }
});

test('phone diagnostic events are correlated markers without room authority or payload data', () => {
  const events = [];
  const store = new CameraRooms({ now: () => 1_000_000, diagnostic: event => events.push(event) });
  const created = store.createGuest({ socket: { remoteAddress: '192.0.2.44' }, headers: {} }).room;
  const room = store.get(created.id);
  const claim = store.claim(room, fingerprint);
  store.approve(room, { claim_id: claim.claim_id, fingerprint });
  store.renew(room);
  store.revoke(room);

  assert.deepEqual(events.map(event => event.event), [
    'ROOM_CREATED', 'CLAIMED', 'APPROVED', 'ACTIVE_GRANT_RENEWED', 'ROOM_REVOKED'
  ]);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ['count', 'event', 'marker', 'ref']);
    assert.match(event.ref, /^[0-9a-f]{12}$/);
    assert.equal(event.ref.includes(created.id), false);
  }
  const serialized = JSON.stringify(events);
  for (const secret of [created.id, created.operator_capability, created.join_url, fingerprint, claim.code, claim.claim_id])
    assert.equal(serialized.includes(secret), false);
});

test('phone diagnostics never affect signaling when the log sink throws', () => {
  const store = new CameraRooms({ now: () => 2_000_000, diagnostic: () => { throw new Error('sink'); } });
  const created = store.createGuest({ socket: { remoteAddress: '192.0.2.45' }, headers: {} }).room;
  const room = store.get(created.id);
  const claim = store.claim(room, fingerprint);
  assert.deepEqual(store.approve(room, { claim_id: claim.claim_id, fingerprint }), { ok: true });
});

test('Android association is public HTTPS metadata for the exact camera APK certificate', async () => {
  const response = await request('/.well-known/assetlinks.json', {
    headers: { host: 'live.emberstage.live', origin: undefined }
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.data, [{ relation: ['delegate_permission/common.handle_all_urls'], target: {
    namespace: 'android_app', package_name: 'ai.emberstage.camera', sha256_cert_fingerprints: [
      '28:47:89:50:5F:A4:10:28:06:32:4C:EE:52:69:25:AD:3C:67:4B:B6:56:00:0B:FF:6F:C2:70:1D:42:DD:6C:10'
    ]
  } }]);
  assert.equal(response.headers['cache-control'], 'public, max-age=300');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
});
test('Android association excludes account host, foreign origin and forged TLS forwarding', async () => {
  for (const options of [
    { headers: { host: 'account.emberstage.live', origin: undefined } },
    { headers: { host: 'live.emberstage.live', origin: 'https://elsewhere.example' } },
    { native: true, headers: { host: 'live.emberstage.live', origin: undefined } },
    { native: true, headers: { host: 'live.emberstage.live', origin: undefined, 'x-forwarded-proto': 'https' } }
  ]) assert.equal((await request('/.well-known/assetlinks.json', options)).status, 403);
  assert.equal((await request('/.well-known/assetlinks.json', {
    native: true, peer: '127.0.0.1', headers: { host: 'live.emberstage.live', origin: undefined, 'x-forwarded-proto': 'https' }
  })).status, 200);
  assert.equal((await request('/.well-known/assetlinks.json', {
    method: 'POST', body: {}, headers: { host: 'live.emberstage.live', origin: undefined }
  })).status, 405);
});

test('room creation binds tenant/device, five-minute expiry, fragment-only capability', () => {
  let clock = 1000; const { store, room, created } = fixture({ now: () => clock });
  assert.equal(room.workspaceId, device.workspace_id); assert.equal(room.deviceId, device.id);
  assert.equal(Date.parse(created.expires_at), 301000);
  assert.equal(new URL(created.join_url).search, '');
  assert.equal(new URLSearchParams(new URL(created.join_url).hash.slice(1)).get('capability'), created.capability);
  assert.equal(room.capability, undefined);
  clock = 301000; rejects(() => store.get(created.id), 'CAMERA_ROOM_UNAVAILABLE'); assert.equal(store.rooms.size, 0);
});
test('room inventory and per-device pending generations are bounded', () => {
  const { store } = fixture({ maxRooms: 2 });
  rejects(() => store.create(device, 'https://camera.example'), 'CAMERA_ROOM_EXISTS');
  store.create({ ...device, id: 'second' }, 'https://camera.example');
  rejects(() => store.create({ ...device, id: 'third' }, 'https://camera.example'), 'CAMERA_CAPACITY');
});
test('retained room references cannot authorize claims or signaling after expiry', () => {
  let clock = 0;
  const { store, room, created } = fixture({ now: () => clock });
  const claim = store.claim(room, fingerprint); store.approve(room, claim);
  clock = 300000;
  for (const action of [() => store.claim(room, fingerprint), () => store.approve(room, claim),
    () => store.publisher(room, created.capability, claim.claim_id), () => store.signal(room, 'publisher', 'offer', { sdp: sdp(fingerprint) }),
    () => store.status(room, 'device'), () => store.revoke(room)]) rejects(action, 'CAMERA_ROOM_UNAVAILABLE');
});
test('single pending publisher rejects second claims and invalid fingerprints', () => {
  const { store, room } = fixture();
  rejects(() => store.claim(room, 'secret-like-untrusted-input'), 'CAMERA_FINGERPRINT_INVALID');
  const claim = store.claim(room, fingerprint); assert.match(claim.code, /^\d{6}$/);
  rejects(() => store.claim(room, fingerprint), 'CAMERA_CLAIM_CONFLICT');
  rejects(() => store.claim(room, otherFingerprint), 'CAMERA_CLAIM_CONFLICT');
});
test('approval binds exact claim and fingerprint, rejects replay', () => {
  const { store, room } = fixture(); const claim = store.claim(room, fingerprint);
  rejects(() => store.approve(room, { ...claim, fingerprint: otherFingerprint }), 'CAMERA_APPROVAL_MISMATCH');
  rejects(() => store.approve(room, { ...claim, claim_id: 'stale' }), 'CAMERA_APPROVAL_MISMATCH');
  assert.deepEqual(store.approve(room, claim), { ok: true });
  rejects(() => store.approve(room, claim), 'CAMERA_APPROVAL_MISMATCH');
});
test('capability alone cannot authorize signaling or recover winning claim', () => {
  const { store, room, created } = fixture(); const claim = store.claim(room, fingerprint);
  store.publisher(room, created.capability, claim.claim_id);
  rejects(() => store.publisher(room, created.capability), 'CAMERA_UNAUTHORIZED');
  rejects(() => store.publisher(room, 'wrong', claim.claim_id), 'CAMERA_UNAUTHORIZED');
  assert.equal(store.status(room, 'publisher').claim_id, undefined);
  assert.equal(store.status(room, 'device').code, claim.code);
  rejects(() => store.signal(room, 'publisher', 'offer', { sdp: sdp(fingerprint) }), 'CAMERA_NOT_APPROVED');
});
test('stale generations and revoked claims cannot be reused', () => {
  const { store, room, created, claim } = approved(); store.revoke(room);
  rejects(() => store.publisher(room, created.capability, claim.claim_id), 'CAMERA_REVOKED');
  rejects(() => store.approve(room, claim), 'CAMERA_APPROVAL_MISMATCH');
  const replacement = store.create(device, 'https://camera.example').room;
  assert.notEqual(replacement.id, created.id);
  rejects(() => store.publisher(store.get(replacement.id), created.capability, claim.claim_id), 'CAMERA_UNAUTHORIZED');
  assert.equal(room.offer, null); assert.deepEqual(room.candidates.publisher, []);
});
test('cross-device and cross-workspace access is forbidden', () => {
  const { store, room } = fixture();
  for (const wrong of [{ ...device, id: 'other' }, { ...device, workspace_id: 'other' }, { ...device, status: 'revoked' }]) rejects(() => store.device(room, wrong), 'CAMERA_FORBIDDEN');
});
test('SDP is limited to 32KiB bytes and approved DTLS fingerprint; no replay or reversed roles', () => {
  const { store, room } = approved();
  rejects(() => store.signal(room, 'publisher', 'offer', { sdp: sdp(otherFingerprint) }), 'CAMERA_APPROVAL_MISMATCH');
  rejects(() => store.signal(room, 'publisher', 'offer', { sdp: 'é'.repeat(17000) }), 'CAMERA_SDP_INVALID');
  rejects(() => store.signal(room, 'publisher', 'offer', { sdp: 'v=0\r\n' }), 'CAMERA_SDP_FINGERPRINT_INVALID');
  rejects(() => store.signal(room, 'device', 'answer', { sdp: sdp(otherFingerprint) }), 'CAMERA_SIGNAL_REPLAY');
  rejects(() => store.signal(room, 'device', 'offer', { sdp: sdp(fingerprint) }), 'CAMERA_FORBIDDEN');
  const exact = sdp(fingerprint) + ' '.repeat(32768 - Buffer.byteLength(sdp(fingerprint)));
  store.signal(room, 'publisher', 'offer', { sdp: exact });
  rejects(() => store.signal(room, 'publisher', 'offer', { sdp: exact }), 'CAMERA_SIGNAL_REPLAY');
  store.signal(room, 'device', 'answer', { sdp: sdp(otherFingerprint) }); assert.equal(room.phase, 'answered');
  rejects(() => store.signal(room, 'device', 'answer', { sdp: sdp(otherFingerprint) }), 'CAMERA_SIGNAL_REPLAY');
});
test('candidate queues, payloads, cursors and embedded SDP candidates are bounded', () => {
  const { store, room } = approved();
  store.signal(room, 'publisher', 'offer', { sdp: sdp(fingerprint) });
  const candidate = { candidate: 'candidate:synthetic', sdpMid: '0', sdpMLineIndex: 0 };
  for (const side of ['device', 'publisher']) {
    for (let i = 0; i < 64; i++) store.signal(room, side, 'candidate', { candidate });
    rejects(() => store.signal(room, side, 'candidate', { candidate }), 'CAMERA_CANDIDATE_LIMIT');
  }
  assert.equal(store.candidates(room, 'device', '0').candidates.length, 64);
  assert.deepEqual(store.candidates(room, 'publisher', '64'), { candidates: [], next: 64 });
  for (const cursor of ['65', '-1', '1.1', '01', 'NaN']) rejects(() => store.candidates(room, 'device', cursor), 'CAMERA_CURSOR_INVALID');
  rejects(() => store.signal(room, 'device', 'candidate', { candidate: { ...candidate, candidate: 'x'.repeat(2049) } }), 'CAMERA_CANDIDATE_INVALID');
  const f = approved();
  rejects(() => f.store.signal(f.room, 'publisher', 'offer', { sdp: sdp(fingerprint) + 'a=candidate:synthetic\r\n'.repeat(65) }), 'CAMERA_CANDIDATE_LIMIT');
  f.store.signal(f.room, 'publisher', 'offer', { sdp: sdp(fingerprint) + 'a=candidate:synthetic\r\n'.repeat(64) });
  rejects(() => f.store.signal(f.room, 'publisher', 'candidate', { candidate }), 'CAMERA_CANDIDATE_LIMIT');
});
test('strict Origin and HTTPS reject null, foreign, missing mutation origin and forged forwarding', () => {
  const req = { method: 'POST', headers: { host: 'camera.example', origin: 'https://camera.example' }, socket: { encrypted: true, remoteAddress: '192.0.2.1' } };
  assert.equal(cameraSecurity(req, process.env.APP_BASE_URL), process.env.APP_BASE_URL);
  for (const origin of [undefined, 'null', 'https://evil.example']) rejects(() => cameraSecurity({ ...req, headers: { ...req.headers, origin } }, process.env.APP_BASE_URL), 'CAMERA_ORIGIN_DENIED');
  rejects(() => cameraSecurity(req, 'http://camera.example'), 'CAMERA_HTTPS_REQUIRED');
  rejects(() => cameraSecurity({ ...req, headers: { ...req.headers, host: 'evil.example' } }, process.env.APP_BASE_URL), 'CAMERA_HTTPS_REQUIRED');
  rejects(() => cameraSecurity({ ...req, socket: { encrypted: false, remoteAddress: '192.0.2.1' }, headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, process.env.APP_BASE_URL), 'CAMERA_HTTPS_REQUIRED');
  assert.equal(cameraSecurity({ ...req, socket: { encrypted: false, remoteAddress: '127.0.0.1' }, headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, process.env.APP_BASE_URL), process.env.APP_BASE_URL);
  assert.equal(cameraSecurity({ ...req, method: 'GET', headers: { host: 'camera.example', 'sec-fetch-site': 'same-origin' } }, process.env.APP_BASE_URL), process.env.APP_BASE_URL);
  const split = { ...req, headers: { host: 'live.example', origin: 'https://account.example' } };
  assert.equal(cameraSecurity(split, 'https://live.example', false, 'https://account.example'), 'https://live.example');
  rejects(() => cameraSecurity({ ...split, headers: { ...split.headers, origin: 'https://evil.example' } }, 'https://live.example', false, 'https://account.example'), 'CAMERA_ORIGIN_DENIED');
});
test('guest read-only browser GET permits absent Origin only with exact same-origin metadata', () => {
  const origin = 'https://live.emberstage.live';
  const req = { method: 'GET', headers: { host: 'live.emberstage.live', 'sec-fetch-site': 'same-origin' }, socket: { encrypted: true, remoteAddress: '192.0.2.1' } };
  assert.equal(guestCameraSecurity(req), origin);
  for (const site of [undefined, 'same-site', 'cross-site', 'none']) rejects(() => guestCameraSecurity({ ...req, headers: { ...req.headers, 'sec-fetch-site': site } }), 'CAMERA_ORIGIN_DENIED');
  for (const value of ['null', '', [origin], origin + ', ' + origin, 'https://account.emberstage.live', 'https://evil.example']) rejects(() => guestCameraSecurity({ ...req, headers: { ...req.headers, origin: value } }), 'CAMERA_ORIGIN_DENIED');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) rejects(() => guestCameraSecurity({ ...req, method }), 'CAMERA_ORIGIN_DENIED');
  rejects(() => guestCameraSecurity({ ...req, headers: { ...req.headers, host: 'evil.example' } }), 'CAMERA_HTTPS_REQUIRED');
  rejects(() => guestCameraSecurity({ ...req, socket: { ...req.socket, encrypted: false }, headers: { ...req.headers, 'x-forwarded-proto': 'https' } }), 'CAMERA_HTTPS_REQUIRED');
});
test('real main handler admits authenticated same-origin browser answer reads without weakening roles or claim binding', async () => {
  const origin = 'https://live.emberstage.live', host = 'live.emberstage.live';
  const room = (await request('/api/camera/guest-rooms', { method: 'POST', body: {}, headers: { host, origin } })).data.room;
  const publisher = new URLSearchParams(new URL(room.join_url).hash.slice(1)).get('capability');
  const base = `/api/camera/rooms/${room.id}`;
  const claim = (await request(base + '/claim', { method: 'POST', body: { fingerprint }, headers: { host, origin, authorization: `Bearer ${publisher}` } })).data;
  const headers = { host, origin: undefined, 'sec-fetch-site': 'same-origin', authorization: `Bearer ${publisher}`, 'x-camera-claim': claim.claim_id };
  const pending = await request(base + '/answer', { headers });
  assert.equal(pending.status, 409); assert.equal(pending.data.error, 'CAMERA_NOT_APPROVED');
  assert.equal((await request(base + '/answer', { headers: { ...headers, 'x-camera-claim': undefined } })).status, 401);
  assert.equal((await request(base + '/status', { headers })).status, 401);
  assert.equal((await request(base + '/answer', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await request(base + '/offer', { method: 'POST', body: { sdp: sdp(fingerprint) }, headers })).status, 403);
  await request(base + '/revoke', { method: 'POST', body: {}, headers: { host, origin, authorization: `Bearer ${room.operator_capability}` } });
});
test('HTTP contract with synthetic streams: auth, claim, code, approval, signaling, revoke', async () => {
  assert.equal((await request('/api/device/camera-rooms', { method: 'POST', body: {} })).status, 401);
  const created = await request('/api/device/camera-rooms', { method: 'POST', body: {}, headers: auth });
  assert.equal(created.status, 200); const room = created.data.room, base = `/api/camera/rooms/${room.id}`;
  const publisher = { authorization: `Bearer ${room.capability}` };
  const claiming = await request(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: publisher });
  assert.equal(claiming.status, 200); const claim = claiming.data;
  const pub = { ...publisher, 'x-camera-claim': claim.claim_id };
  assert.equal((await request(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: publisher })).status, 409);
  assert.equal((await request(`${base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: pub })).status, 409);
  assert.equal((await request(`${base}/status`, { headers: publisher })).status, 401);
  const status = await request(`${base}/status`, { headers: auth }); assert.equal(status.data.code, claim.code);
  assert.equal((await request(`${base}/approve`, { method: 'POST', body: { ...claim, fingerprint: otherFingerprint }, headers: auth })).status, 409);
  assert.equal((await request(`${base}/approve`, { method: 'POST', body: claim, headers: auth })).status, 200);
  assert.equal((await request(`${base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: pub })).status, 202);
  assert.equal((await request(`${base}/offer`, { headers: auth })).data.sdp, sdp(fingerprint));
  assert.equal((await request(`${base}/answer`, { method: 'POST', body: { sdp: sdp(otherFingerprint) }, headers: auth })).status, 202);
  assert.equal((await request(`${base}/answer`, { headers: pub })).data.sdp, sdp(otherFingerprint));
  assert.equal((await request(`${base}/candidate`, { method: 'POST', body: { candidate: { candidate: 'synthetic', sdpMid: '0', sdpMLineIndex: 0 } }, headers: pub })).status, 202);
  assert.equal((await request(`${base}/candidates?from=0`, { headers: auth })).data.next, 1);
  assert.equal((await request(`${base}/revoke`, { method: 'POST', body: {}, headers: auth })).status, 200);
  assert.equal((await request(`${base}/status`, { headers: auth })).data.phase, 'revoked');
  assert.equal((await request(`${base}/answer`, { headers: pub })).status, 410);
});
test('native install page is uncredentialed, forbids browser capture and retires its script', async () => {
  const created = await request('/api/device/camera-rooms', { method: 'POST', body: {}, headers: auth });
  assert.equal(created.status, 200);
  const { id, capability } = created.data.room;
  const page = await request(`/camera/join/${id}`, { headers: { origin: undefined } });
  assert.equal(page.status, 200); assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(page.headers['permissions-policy'], 'camera=(), microphone=()');
  for (const secret of [capability, deviceToken, 'NANGO_SECRET_KEY', 'contribution_key', 'provider_token']) assert.ok(!page.body.includes(secret));
  assert.match(page.body, /Install APK/); assert.ok(!/<script|<video|id="start"|id="stop"/.test(page.body));
  assert.equal((await request('/camera/join/missing')).status, 404);
  const script = await request('/camera/camera.js'); assert.equal(script.status, 410);
  assert.equal(script.data.error, 'CAMERA_WEB_RETIRED');
  assert.ok(!script.body.includes(capability));
  await request(`/api/camera/rooms/${id}/revoke`, { method: 'POST', body: {}, headers: auth });
});

test('approved app install styling is hash-bound and fonts stay on the camera origin', async () => {
  const f = guestHarness();
  const created = await f.create();
  const page = await f.send(`/camera/join/${created.data.room.id}`);
  assert.equal(page.status, 200);
  const style = page.body.match(/<style>([\s\S]*?)<\/style>/)?.[1]; assert.ok(style);
  const hash = crypto.createHash('sha256').update(style).digest('base64');
  assert.ok(page.headers['content-security-policy'].includes(`style-src 'sha256-${hash}'`));
  assert.ok(!page.headers['content-security-policy'].includes('unsafe-inline'));
  assert.match(page.headers['content-security-policy'], /font-src 'self'/);
  assert.ok(!/fonts\.googleapis|fonts\.gstatic/.test(page.body));
  assert.match(page.headers['content-security-policy'], /script-src 'none'/);
  assert.match(page.body, /releases\/download\/camera-prototype-v0\.2\/Emberstage-Camera\.apk/);
  assert.match(page.body, /Open the app and scan Desk QR/);
  const font = await f.send('/camera/inter.ttf');
  assert.equal(font.status, 200); assert.equal(font.headers['content-type'], 'font/ttf');
  assert.deepEqual(font.bodyBytes, readFileSync(new URL('../public/camera-inter.ttf', import.meta.url)));
  const license = await f.send('/camera/inter-license.txt');
  assert.match(license.body, /SIL OPEN FONT LICENSE/);
});

test('full HTTP handler admits only same-origin guest install assets and returns retired script status', async () => {
  const headers = { host: 'live.emberstage.live', origin: undefined };
  const logo = await request('/camera/brand.svg', { headers });
  assert.equal(logo.status, 200);
  assert.equal(logo.headers['permissions-policy'], 'camera=(), microphone=()');
  assert.match(logo.body, /<svg/);
  assert.equal((await request('/camera/inter.ttf', { headers })).status, 200);
  const retired = await request('/camera/camera.js', { headers });
  assert.equal(retired.status, 410);
  assert.equal(retired.data.error, 'CAMERA_WEB_RETIRED');
  assert.equal((await request('/camera/brand.svg', { headers: { ...headers, origin: 'https://evil.example' } })).status, 403);
});
test('marker-only failures, body limits, absent/cross origins and disabled gate do not leak input', async () => {
  const logs = []; const original = console.error; console.error = (...args) => logs.push(args);
  try {
    for (const options of [
      { method: 'POST', body: '{"private": secret-SDP-token-fingerprint', headers: auth },
      { method: 'POST', body: { private: 'secret'.repeat(10000) }, headers: auth },
      { method: 'POST', body: {}, headers: { ...auth, origin: 'null' } },
      { method: 'POST', body: {}, headers: { ...auth, origin: 'https://evil.example' } },
      { method: 'POST', body: {}, headers: { ...auth, origin: undefined } },
      { method: 'POST', body: {}, headers: { authorization: 'Bearer secret-SDP-token-fingerprint' } }
    ]) {
      const response = await request('/api/device/camera-rooms', options);
      assert.ok(response.status >= 400); assert.match(response.data.error, /^CAMERA_[A-Z_]+$/);
      assert.ok(!response.body.includes('secret')); assert.equal(response.headers['cache-control'], 'no-store');
    }
    process.env.CAMERA_ROOMS_ENABLED = 'false';
    assert.deepEqual((await request('/api/device/camera-rooms', { method: 'POST', body: {}, headers: auth })).data, { error: 'CAMERA_DISABLED' });
    assert.deepEqual(logs, []);
  } finally { console.error = original; process.env.CAMERA_ROOMS_ENABLED = 'true'; }
  for (const file of ['camera-rooms.js']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    const writer = source.match(/function writeCameraDiagnostic\(entry\) \{[\s\S]*?\n\}/)?.[0];
    assert.ok(writer, 'camera diagnostics have one dedicated writer');
    assert.match(writer, /console\.info\(`camera_diag ref=\$\{entry\.ref\} event=\$\{entry\.event\} count=\$\{entry\.count\}`/);
    assert.ok(!/console\.|nangoClient|workerManager|ffmpeg|child_process/.test(source.replace(writer, '')));
    assert.deepEqual([...writer.matchAll(/\$\{([^}]+)\}/g)].map(m => m[1]),
      ['entry.ref', 'entry.event', 'entry.count', 'entry.marker']);
  }
});
test('revoked owner device invalidates publisher access immediately', async () => {
  const created = await request('/api/device/camera-rooms', { method: 'POST', body: {}, headers: auth });
  assert.equal(created.status, 200); const room = created.data.room;
  database.run("UPDATE devices SET status = 'revoked' WHERE id = ?", [device.id]);
  assert.equal((await request(`/api/camera/rooms/${room.id}/claim`, { method: 'POST', body: { fingerprint }, headers: { authorization: `Bearer ${room.capability}` } })).status, 404);
});

const liveHeaders = { host: 'live.emberstage.live', origin: 'https://live.emberstage.live' };
function guestHarness(options, authority = {}) {
  const store = new CameraRooms(options), routes = [];
  installCameraRoutes({ store, config: { CAMERA_PUBLIC_ORIGIN: 'https://camera.example', APP_BASE_URL: 'https://account.example' },
    addRoute: (method, path, handler) => routes.push({ method, regex: new RegExp(`^${path.replace(':id', '([^/]+)')}$`), handler }),
    authAndAuthorize: authority.authAndAuthorize || (() => { throw new Error('Guest must not invoke account/device authentication'); }),
    deviceActive: authority.deviceActive || (() => { throw new Error('Guest must not read device/workspace state'); }),
    json: (res, data, status = 200, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data));
    } });
  const handler = async (req, res) => {
    const pathname = new URL(req.url, 'https://live.emberstage.live').pathname;
    const route = routes.find(r => r.method === req.method && r.regex.test(pathname));
    assert.ok(route); req.params = { id: route.regex.exec(pathname)[1] }; await route.handler(req, res);
  };
  const send = (url, options = {}) => request(url, { ...options, handler, headers: { ...liveHeaders, ...options.headers } });
  const create = () => send('/api/camera/guest-rooms', { method: 'POST', body: {} });
  return { store, send, create };
}
const publisherCapability = room => new URLSearchParams(new URL(room.join_url).hash.slice(1)).get('capability');
const snapshot = value => deserialize(serialize(value));

async function renewalFixture(guest, phase = 'approved') {
  let clock = 0, enabled = true, currentDevice = device;
  const f = guestHarness({ now: () => clock }, guest ? {} : {
    authAndAuthorize: (req, res) => {
      if (req.headers.authorization === auth.authorization) return { type: 'device', device: currentDevice };
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'CAMERA_UNAUTHORIZED' })); return null;
    },
    deviceActive: () => enabled,
  });
  const send = guest ? f.send : (url, options = {}) => f.send(url, { ...options,
    headers: { host: 'camera.example', origin: 'https://camera.example', ...options.headers } });
  const created = await send(guest ? '/api/camera/guest-rooms' : '/api/device/camera-rooms', { method: 'POST', body: {}, headers: guest ? {} : auth });
  assert.equal(created.status, 200);
  const room = created.data.room, base = `/api/camera/rooms/${room.id}`;
  const op = guest ? { authorization: `Bearer ${room.operator_capability}` } : auth;
  const publisher = { authorization: `Bearer ${guest ? publisherCapability(room) : room.capability}` };
  let claim;
  if (phase !== 'waiting') {
    const result = await send(base + '/claim', { method: 'POST', body: { fingerprint }, headers: publisher });
    assert.equal(result.status, 200); claim = result.data;
  }
  const pub = { ...publisher, 'x-camera-claim': claim?.claim_id };
  if (!['waiting', 'pending'].includes(phase)) {
    assert.equal((await send(base + '/approve', { method: 'POST', body: claim, headers: op })).status, 200);
    if (['offered', 'answered'].includes(phase)) {
      assert.equal((await send(base + '/offer', { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: pub })).status, 202);
      const candidate = { candidate: 'candidate:1 1 udp 123 192.0.2.8 9000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
      for (const headers of [op, pub]) assert.equal((await send(base + '/candidate', { method: 'POST', body: { candidate }, headers })).status, 202);
    }
    if (phase === 'answered') assert.equal((await send(base + '/answer', { method: 'POST', body: { sdp: sdp(otherFingerprint) }, headers: op })).status, 202);
  }
  return { ...f, send, room, base, op, pub, claim,
    clock: value => { clock = value; }, disable: () => { enabled = false; },
    changeDevice: value => { currentDevice = value; },
    renew: (options = {}) => send(base + '/renew', { method: 'POST', body: {}, headers: op, ...options }),
    status: () => send(base + '/status', { headers: op }) };
}

for (const guest of [true, false]) {
  const kind = guest ? 'guest operator' : 'durable device';
  test(`${kind} first renewal converts 290s and 10s invites in every approved phase without identity/signaling mutation`, async () => {
    for (const phase of ['approved', 'offered', 'answered']) for (const remaining of [290000, 10000]) {
      const f = await renewalFixture(guest, phase), state = f.store.get(f.room.id);
      assert.equal(state.active, false);
      assert.deepEqual((await f.status()).data, { phase, expires_at: f.room.expires_at,
        claim_id: f.claim.claim_id, code: f.claim.code, fingerprint });
      const originalClaim = state.claim, originalCandidates = state.candidates;
      const before = snapshot(state);
      const clock = 300000 - remaining; f.clock(clock);
      const renewed = await f.renew();
      assert.equal(renewed.status, 200); assert.equal(renewed.headers['cache-control'], 'no-store');
      assert.deepEqual(renewed.data, { ok: true, expires_at: new Date(clock + 60000).toISOString(), active: true });
      assert.deepEqual(state, { ...before, active: true, deadline: clock + 60000 });
      assert.equal(state.claim, originalClaim); assert.equal(state.candidates, originalCandidates);
      const status = await f.status();
      assert.deepEqual(status.data, { phase, expires_at: renewed.data.expires_at, active: true,
        claim_id: f.claim.claim_id, code: f.claim.code, fingerprint });
    }
  });
  test(`${kind} active renewals are no-write above 30s and reset to now+60s without stacking`, async () => {
    const f = await renewalFixture(guest); f.clock(10000);
    const first = await f.renew(), state = f.store.get(f.room.id);
    // Setters prove even identical-value writes are absent on the no-write path.
    for (const key of ['deadline', 'active']) {
      const value = state[key]; Object.defineProperty(state, key, { configurable: true, enumerable: true,
        get: () => value, set: () => assert.fail(`duplicate wrote ${key}`) });
    }
    for (const clock of [10000, 20000, 39999]) {
      f.clock(clock); assert.deepEqual((await f.renew()).data, first.data);
    }
    Object.defineProperty(state, 'deadline', { value: 70000, writable: true, enumerable: true, configurable: true });
    Object.defineProperty(state, 'active', { value: true, writable: true, enumerable: true, configurable: true });
    for (const clock of [40000, 99000]) {
      f.clock(clock); const result = await f.renew();
      assert.equal(result.status, 200); assert.equal(Date.parse(result.data.expires_at), clock + 60000);
      assert.deepEqual((await f.renew()).data, result.data);
    }
  });
  test(`${kind} waiting/pending renewal is denied and retains the five-minute invite`, async () => {
    for (const phase of ['waiting', 'pending']) {
      const f = await renewalFixture(guest, phase), before = snapshot(f.store.get(f.room.id));
      f.clock(290000); const denied = await f.renew();
      assert.equal(denied.status, 409); assert.deepEqual(denied.data, { error: 'CAMERA_NOT_APPROVED' });
      assert.deepEqual(f.store.get(f.room.id), before); assert.equal((await f.status()).data.active, undefined);
      f.clock(300000); assert.equal((await f.status()).status, 404);
    }
  });
  test(`${kind} renewal rejects invalid JSON, origins, hosts, untrusted TLS and disabled gate without mutation`, async () => {
    const f = await renewalFixture(guest), before = snapshot(f.store.get(f.room.id));
    for (const body of [undefined, '', ' ', 'null', '[]', 'true', '1', '{bad', { claim_id: f.claim.claim_id }, { active: true }]) {
      const result = await f.renew({ body }); assert.equal(result.status, 400); assert.deepEqual(result.data, { error: 'CAMERA_BODY_INVALID' });
    }
    for (const origin of [undefined, 'null', '', 'https://evil.example']) {
      const result = await f.renew({ headers: { ...f.op, origin, 'sec-fetch-site': 'same-origin' } });
      assert.equal(result.status, 403); assert.deepEqual(result.data, { error: 'CAMERA_ORIGIN_DENIED' });
    }
    for (const options of [{ headers: { ...f.op, host: 'evil.example' } },
      { native: true, headers: { ...f.op, 'x-forwarded-proto': 'https' } }]) {
      const result = await f.renew(options); assert.equal(result.status, 403); assert.deepEqual(result.data, { error: 'CAMERA_HTTPS_REQUIRED' });
    }
    process.env.CAMERA_ROOMS_ENABLED = 'false';
    try { assert.deepEqual((await f.renew()).data, { error: 'CAMERA_DISABLED' }); }
    finally { process.env.CAMERA_ROOMS_ENABLED = 'true'; }
    assert.deepEqual(f.store.get(f.room.id), before);
  });
  test(`${kind} publisher, cookies and unrelated authority cannot renew`, async () => {
    const f = await renewalFixture(guest), before = snapshot(f.store.get(f.room.id));
    for (const headers of [f.pub, { authorization: f.pub.authorization }, {}, { cookie: 'session=synthetic' },
      { authorization: 'Bearer synthetic-unrelated-capability', cookie: 'session=synthetic' },
      ...(guest ? [auth, { ...auth, cookie: 'session=synthetic' }] : [])]) {
      const denied = await f.renew({ headers }); assert.equal(denied.status, 401);
    }
    if (!guest) {
      for (const wrong of [{ ...device, id: 'other' }, { ...device, workspace_id: 'other' }, { ...device, status: 'revoked' }]) {
        f.changeDevice(wrong); assert.equal((await f.renew()).status, 403);
      }
      f.changeDevice(device);
    }
    assert.deepEqual(f.store.get(f.room.id), before);
  });
  test(`${kind} active orphan expires at 60s and expiry/revoke never revive retained rooms`, async () => {
    const f = await renewalFixture(guest); f.clock(10000); await f.renew();
    const state = f.store.get(f.room.id); f.clock(69999); assert.equal((await f.status()).status, 200);
    f.clock(70000);
    for (const url of ['/renew', '/status', '/offer', '/candidates']) {
      const result = url === '/renew' ? await f.renew() : await f.send(f.base + url, { headers: f.op });
      assert.equal(result.status, 404);
    }
    assert.equal(f.store.rooms.size, 0); rejects(() => f.store.renew(state), 'CAMERA_ROOM_UNAVAILABLE');
    const revoked = await renewalFixture(guest); await revoked.renew();
    const old = revoked.store.get(revoked.room.id);
    assert.equal((await revoked.send(revoked.base + '/revoke', { method: 'POST', body: {}, headers: revoked.op })).status, 200);
    assert.equal((await revoked.renew()).status, guest ? 404 : 409);
    rejects(() => revoked.store.renew(old), guest ? 'CAMERA_ROOM_UNAVAILABLE' : 'CAMERA_NOT_APPROVED');
    if (!guest) assert.equal((await revoked.status()).data.active, undefined);
    const expired = await renewalFixture(guest); expired.clock(300000); assert.equal((await expired.renew()).status, 404);
  });
  test(`${kind} renewal requires the live claim/fingerprint and rechecks expiry/revocation after body reads`, async () => {
    for (const corrupt of [state => { state.claim = null; }, state => { state.claim.id = 'stale'; },
      state => { state.claim.fingerprint = 'invalid'; }]) {
      const f = await renewalFixture(guest), state = f.store.get(f.room.id); corrupt(state);
      const before = snapshot(state); assert.equal((await f.renew()).status, 409); assert.deepEqual(state, before);
    }
    for (const revoked of [false, true]) {
      const f = await renewalFixture(guest), state = f.store.get(f.room.id);
      const result = await f.renew({ beforeBodyRead: () => revoked ? f.store.revoke(state) : f.clock(300000) });
      assert.equal(result.status, revoked && !guest ? 409 : 404); assert.equal(state.active, false);
    }
    if (!guest) {
      for (const revoke of [f => f.disable(), f => f.changeDevice({ ...device, status: 'revoked' })]) {
        const f = await renewalFixture(false), result = await f.renew({ beforeBodyRead: () => revoke(f) });
        assert.ok([403, 404].includes(result.status)); assert.equal(f.store.get(f.room.id).active, false);
      }
    }
  });
}

test('guest creation has exactly two independent 256-bit capabilities, hashes only, no identity', async () => {
  const { store, create } = guestHarness({ now: () => 1000 });
  const response = await create(); assert.equal(response.status, 200);
  const room = response.data.room, publisher = publisherCapability(room);
  assert.deepEqual(Object.keys(response.data), ['room']);
  assert.deepEqual(Object.keys(room).sort(), ['expires_at', 'id', 'join_url', 'operator_capability']);
  for (const cap of [room.operator_capability, publisher]) assert.equal(Buffer.from(cap, 'base64url').length, 32);
  assert.notEqual(room.operator_capability, publisher); assert.notEqual(room.id, publisher);
  assert.equal(Date.parse(room.expires_at), 301000); assert.equal(new URL(room.join_url).search, '');
  const state = store.get(room.id);
  assert.equal(state.deviceId, undefined); assert.equal(state.workspaceId, undefined);
  assert.equal(state.operatorHash.length, 32); assert.equal(state.capabilityHash.length, 32);
  for (const cap of [room.operator_capability, publisher]) assert.ok(!JSON.stringify([...store.rooms]).includes(cap));
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('guest creation rejects ambient authority, untrusted origins/hosts and every nonempty body with markers only', async () => {
  const { send, store } = guestHarness(); const logs = [];
  const originals = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...args) => logs.push(args);
  try {
    for (const options of [
      { headers: { origin: undefined } }, { headers: { origin: 'null' } },
      { headers: { origin: 'https://account.example' } }, { headers: { origin: 'https://evil.example' } },
      { headers: { host: 'live.emberstage.live:443' } }, { headers: { host: 'account.example' } },
      { headers: { cookie: '' } }, { headers: { cookie: 'session=secret' } },
      { headers: { authorization: '' } }, { headers: { authorization: `Bearer ${deviceToken}` } },
      ...[undefined, '', 'null', '[]', '{"private":secret}', { device: 'secret' }, { workspace: 'secret' },
        { ip: '192.0.2.8' }, { url: 'https://evil.example' }, { key: 'secret' }].map(body => ({ body }))
    ]) {
      const response = await send('/api/camera/guest-rooms', { method: 'POST', body: {}, ...options });
      assert.ok(response.status >= 400); assert.match(response.data.error, /^CAMERA_[A-Z_]+$/);
      assert.ok(!response.body.includes('secret')); assert.equal(response.headers['cache-control'], 'no-store');
    }
    const created = await send('/api/camera/guest-rooms', { method: 'POST', body: {} });
    const room = created.data.room;
    await send(`/api/camera/rooms/${room.id}/status`, { headers: { authorization: `Bearer ${publisherCapability(room)}` } });
    assert.deepEqual(logs, []); assert.equal(store.rooms.size, 1);
  } finally { [console.log, console.warn, console.error] = originals; }
});

test('guest roles bind approval, code/status, offer/answer and candidate exchange without device authority', async () => {
  const { send, create } = guestHarness(); const room = (await create()).data.room;
  const base = `/api/camera/rooms/${room.id}`, op = { authorization: `Bearer ${room.operator_capability}` };
  const publisher = { authorization: `Bearer ${publisherCapability(room)}` };
  const claim = (await send(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: publisher })).data;
  assert.match(claim.code, /^\d{6}$/);
  const pub = { ...publisher, 'x-camera-claim': claim.claim_id };
  for (const headers of [publisher, pub, auth, {}]) {
    const status = await send(`${base}/status`, { headers }); assert.equal(status.status, 401);
    assert.ok(!status.body.includes(claim.code)); assert.ok(!status.body.includes(claim.claim_id));
    assert.equal((await send(`${base}/approve`, { method: 'POST', body: claim, headers })).status, 401);
    assert.equal((await send(`${base}/revoke`, { method: 'POST', body: {}, headers })).status, 401);
  }
  assert.equal((await send(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: op })).status, 403);
  assert.equal((await send(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: publisher })).status, 409);
  assert.equal((await send(`${base}/status`, { headers: op })).data.code, claim.code);
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: pub })).status, 409);
  assert.equal((await send(`${base}/approve`, { method: 'POST', body: { ...claim, fingerprint: otherFingerprint }, headers: op })).status, 409);
  assert.equal((await send(`${base}/approve`, { method: 'POST', body: claim, headers: op })).status, 200);
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: op })).status, 403);
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp: sdp(otherFingerprint) }, headers: pub })).status, 409);
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: publisher })).status, 401);
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: pub })).status, 202);
  assert.equal((await send(`${base}/offer`, { headers: op })).data.sdp, sdp(fingerprint));
  assert.equal((await send(`${base}/offer`, { headers: pub })).status, 401);
  assert.equal((await send(`${base}/answer`, { method: 'POST', body: { sdp: sdp(otherFingerprint) }, headers: pub })).status, 401);
  assert.equal((await send(`${base}/answer`, { method: 'POST', body: { sdp: sdp(otherFingerprint) }, headers: op })).status, 202);
  assert.equal((await send(`${base}/answer`, { headers: pub })).data.sdp, sdp(otherFingerprint));
  const candidate = { candidate: 'candidate:1 1 udp 123 192.0.2.8 9000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
  for (const headers of [pub, op]) assert.equal((await send(`${base}/candidate`, { method: 'POST', body: { candidate }, headers })).status, 202);
  for (const headers of [pub, op]) assert.equal((await send(`${base}/candidates?from=0`, { headers })).data.next, 1);
  assert.equal((await send(`${base}/status`, { headers: { ...op, origin: 'https://account.example' } })).status, 403);
});

test('guest ICE admits canonical UDP host names and drops TCP without bypassing candidate bounds', async () => {
  const ready = async () => {
    const { send, create, store } = guestHarness();
    const room = (await create()).data.room;
    const base = `/api/camera/rooms/${room.id}`;
    const publisher = { authorization: `Bearer ${publisherCapability(room)}` };
    const claim = (await send(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: publisher })).data;
    const pub = { ...publisher, 'x-camera-claim': claim.claim_id };
    const op = { authorization: `Bearer ${room.operator_capability}` };
    await send(`${base}/approve`, { method: 'POST', body: claim, headers: op });
    return { send, room, base, pub, store };
  };
  const live = await ready();
  await live.send(`${live.base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) }, headers: live.pub });
  const host = { candidate: 'candidate:1 1 udp 2130706431 192.0.2.8 9000 typ host generation 0 network-id 1 network-cost 999', sdpMid: '0', sdpMLineIndex: 0 };
  assert.equal((await live.send(`${live.base}/candidate`, { method: 'POST', body: { candidate: host }, headers: live.pub })).status, 202);
  const hostname = '123e4567-e89b-42d3-a456-426614174000.local';
  const mdns = { ...host, candidate: host.candidate.replace('192.0.2.8', hostname) };
  assert.equal((await live.send(`${live.base}/candidate`, { method: 'POST', body: { candidate: mdns }, headers: live.pub })).status, 202);
  assert.deepEqual(live.store.get(live.room.id).candidates.publisher, [host, mdns]);
  const tcp = { ...host, candidate: 'candidate:1 1 tcp 123 192.0.2.8 9 typ host tcptype active generation 0' };
  assert.equal((await live.send(`${live.base}/candidate`, { method: 'POST', body: { candidate: tcp }, headers: live.pub })).status, 202);
  assert.deepEqual(live.store.get(live.room.id).candidates.publisher, [host, mdns]);
  assert.equal(live.store.get(live.room.id).ignoredCandidates.publisher, 1);
  for (const candidate of [
    'candidate:1 1 udp 123 192.0.2.8 9000 typ srflx raddr 198.51.100.1 rport 8999',
    'candidate:1 1 udp 123 192.0.2.8 9000 typ prflx',
    'candidate:1 1 udp 123 192.0.2.8 9000 typ relay raddr 198.51.100.1 rport 8999',
    'candidate:1 1 udp 123 192.0.2.8 9000 typ host raddr 198.51.100.1 rport 8999',
    'candidate:1 1 tcp 123 192.0.2.8 9000 typ host',
    'candidate:1 1 tcp 123 192.0.2.8 9000 typ host tcptype other',
    'candidate:1 1 tcp 123 192.0.2.8 9000 typ host tcptype active raddr 198.51.100.1 rport 8999',
    'candidate:1 1 udp 123 192.0.2.8 9000 typ host tcptype active',
    'candidate:1 1 udp 123 phone.local 9000 typ host',
    ...[hostname.toUpperCase(), `${hostname}.`, `extra.${hostname}`, `${hostname}%1`, hostname.replace('000.local', '00.local')]
      .map(name => `candidate:1 1 udp 123 ${name} 9000 typ host`),
    `candidate:1 1 udp 123 ${hostname} 9000 typ srflx`,
    `candidate:1 1 udp 123 ${hostname} 9000 typ host rport 8999`,
    `candidate:1 1 tcp 123 ${hostname} 9 typ host tcptype active tcptype passive`,
  ]) {
    const result = await live.send(`${live.base}/candidate`, { method: 'POST', body: { candidate: { ...host, candidate } }, headers: live.pub });
    assert.equal(result.status, 400, candidate);
    assert.deepEqual(result.data, { error: 'CAMERA_CANDIDATE_INVALID' });
    assert.ok(!result.body.includes('192.0.2.8'));
  }

  const embeddedRelay = await ready();
  const relaySdp = sdp(fingerprint).replace('m=video', 'a=candidate:1 1 udp 123 192.0.2.8 9000 typ relay raddr 198.51.100.1 rport 8999\r\nm=video');
  const rejected = await embeddedRelay.send(`${embeddedRelay.base}/offer`, { method: 'POST', body: { sdp: relaySdp }, headers: embeddedRelay.pub });
  assert.equal(rejected.status, 400);
  assert.deepEqual(rejected.data, { error: 'CAMERA_CANDIDATE_INVALID' });

  for (const line of [
    'A=candidate:1 1 udp 2130706431 192.0.2.8 9000 typ host',
    ' a=candidate:1 1 udp 2130706431 192.0.2.8 9000 typ host',
  ]) {
    const variant = await ready();
    const malformedSdp = sdp(fingerprint).replace('m=video', `${line}\r\nm=video`);
    const response = await variant.send(`${variant.base}/offer`, { method: 'POST', body: { sdp: malformedSdp }, headers: variant.pub });
    assert.equal(response.status, 400, line);
    assert.deepEqual(response.data, { error: 'CAMERA_CANDIDATE_INVALID' });
  }

  const embeddedHost = await ready();
  const hostSdp = sdp(fingerprint).replace('m=video', 'a=candidate:1 1 udp 2130706431 192.0.2.8 9000 typ host generation 0\r\nm=video');
  assert.equal((await embeddedHost.send(`${embeddedHost.base}/offer`, { method: 'POST', body: { sdp: hostSdp }, headers: embeddedHost.pub })).status, 202);

  const mixed = await ready();
  const mixedSdp = sdp(fingerprint) + `a=${host.candidate}\r\na=${mdns.candidate}\r\na=${tcp.candidate}\r\n`;
  assert.equal((await mixed.send(`${mixed.base}/offer`, { method: 'POST', body: { sdp: mixedSdp }, headers: mixed.pub })).status, 202);
  assert.equal(mixed.store.get(mixed.room.id).offer, sdp(fingerprint) + `a=${host.candidate}\r\na=${mdns.candidate}\r\n`);
  assert.equal(mixed.store.get(mixed.room.id).embeddedCandidates.publisher, 3);
  for (let i = 0; i < 61; i++) {
    assert.equal((await mixed.send(`${mixed.base}/candidate`, { method: 'POST', body: { candidate: tcp }, headers: mixed.pub })).status, 202);
  }
  const limited = await mixed.send(`${mixed.base}/candidate`, { method: 'POST', body: { candidate: tcp }, headers: mixed.pub });
  assert.equal(limited.status, 429); assert.deepEqual(limited.data, { error: 'CAMERA_CANDIDATE_LIMIT' });
  assert.deepEqual(mixed.store.get(mixed.room.id).candidates.publisher, []);
  assert.equal(mixed.store.get(mixed.room.id).ignoredCandidates.publisher, 61);

  const oversized = await ready();
  const overLimit = await oversized.send(`${oversized.base}/offer`, { method: 'POST', body: { sdp: sdp(fingerprint) + `a=${tcp.candidate}\r\n`.repeat(65) }, headers: oversized.pub });
  assert.equal(overLimit.status, 429); assert.equal(oversized.store.get(oversized.room.id).offer, null);
});

test('guest unknown, expired and revoked are identical 404s; join HTML never reveals phase/capabilities', async () => {
  let clock = 0; const { send, create } = guestHarness({ now: () => clock });
  const expired = (await create()).data.room;
  clock = 1000; const revoked = (await create()).data.room;
  const headers = { authorization: `Bearer ${revoked.operator_capability}` };
  const page = await send(`/camera/join/${revoked.id}`, { headers: { origin: undefined } });
  assert.equal(page.status, 200);
  for (const value of ['waiting', revoked.operator_capability, publisherCapability(revoked)]) assert.ok(!page.body.includes(value));
  assert.equal((await send(`/api/camera/rooms/${revoked.id}/revoke`, { method: 'POST', body: {}, headers })).status, 200);
  clock = 300000;
  for (const id of [revoked.id, expired.id, 'missing']) {
    for (const [url, options] of [[`/camera/join/${id}`, {}], [`/api/camera/rooms/${id}/status`, { headers }],
      [`/api/camera/rooms/${id}/claim`, { method: 'POST', body: { fingerprint }, headers }],
      [`/api/camera/rooms/${id}/revoke`, { method: 'POST', body: {}, headers }]]) {
      const response = await send(url, options); assert.equal(response.status, 404);
      assert.deepEqual(response.data, { error: 'CAMERA_ROOM_UNAVAILABLE' });
    }
  }
});

test('guest cap, coarse-prefix rate bounds, map expiry and spoofed forwarding are bounded', () => {
  let clock = 0; const store = new CameraRooms({ now: () => clock });
  const peer = (ip, forwarded = '198.51.100.1') => ({ socket: { remoteAddress: ip }, headers: { 'x-forwarded-for': forwarded } });
  for (let i = 1; i <= 4; i++) store.createGuest(peer(`192.0.2.${i}`));
  rejects(() => store.createGuest(peer('192.0.2.99')), 'CAMERA_RATE_LIMIT');
  for (let i = 0; i < 4; i++) store.createGuest(peer(i % 2 ? '2001:db8:0:0::1' : '2001:0db8::2'));
  rejects(() => store.createGuest(peer('2001:db8::3')), 'CAMERA_RATE_LIMIT');
  for (let i = 1; i <= 4; i++) store.createGuest(peer('127.0.0.1', `198.51.100.${i}`));
  rejects(() => store.createGuest(peer('127.0.0.1', '198.51.100.99')), 'CAMERA_RATE_LIMIT');
  for (let i = 1; i <= 4; i++) store.createGuest(peer('127.0.0.1', `203.0.113.${i}`));
  rejects(() => store.createGuest(peer('127.0.0.1', '203.0.113.99')), 'CAMERA_RATE_LIMIT');
  for (let i = 1; i <= 4; i++) store.createGuest(peer('198.18.0.1', `192.0.2.${i}`));
  rejects(() => store.createGuest(peer('198.18.0.99', '203.0.113.8')), 'CAMERA_RATE_LIMIT');
  for (const key of store.guestClients.keys()) assert.match(key, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify([...store.guestClients]).includes('192.0.2'));
  clock = 300000; store.sweep(); assert.equal(store.guestClients.size, 0); assert.equal(store.rooms.size, 0);
  store.create(device, 'https://camera.example');
  for (let i = 0; i < 127; i++) store.createGuest(peer(`198.18.${i}.1`));
  rejects(() => store.createGuest(peer('203.0.113.1')), 'CAMERA_CAPACITY'); assert.equal(store.rooms.size, 128);
  const limiter = new CameraRooms();
  for (let i = 0; i < 128; i++) { const room = limiter.createGuest(peer(`198.19.${i}.1`)); limiter.rooms.delete(room.room.id); }
  rejects(() => limiter.createGuest(peer('203.0.113.1')), 'CAMERA_RATE_LIMIT'); assert.equal(limiter.guestClients.size, 128);
});

test('live vhost forwards only the phone camera control API through loopback TLS', () => {
  const deploy = readFileSync(new URL('../deploy/personal-aws/guest.sh', import.meta.url), 'utf8');
  const live = deploy.split("server_name live.emberstage.live;").at(-1)?.split("\n}")[0];
  assert.ok(live, 'live HTTPS vhost is present');
  assert.match(live, /location \^~ \/api\/camera\/\s*\{[\s\S]*?proxy_pass http:\/\/127\.0\.0\.1:3000;[\s\S]*?proxy_set_header Host live\.emberstage\.live;[\s\S]*?proxy_set_header X-Forwarded-Proto https;[\s\S]*?proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(live, /location \^~ \/camera\//);
});

test('main handler preserves guest credential rejection, live-origin admission and disabled gate', async () => {
  for (const headers of [{ ...liveHeaders, cookie: '' }, { ...liveHeaders, authorization: `Bearer ${deviceToken}` },
    { ...liveHeaders, origin: undefined }, { ...liveHeaders, origin: 'https://camera.example' }]) {
    assert.ok((await request('/api/camera/guest-rooms', { method: 'POST', body: {}, headers })).status >= 400);
  }
  const created = await request('/api/camera/guest-rooms', { method: 'POST', body: {}, headers: liveHeaders });
  assert.equal(created.status, 200);
  const room = created.data.room, headers = { ...liveHeaders, authorization: `Bearer ${room.operator_capability}` };
  assert.equal((await request(`/api/camera/rooms/${room.id}/status`, { headers })).status, 200);
  assert.equal((await request(`/api/camera/rooms/${room.id}/revoke`, { method: 'POST', body: {}, headers })).status, 200);
  assert.equal((await request(`/api/camera/rooms/${room.id}/status`, { headers })).status, 404);
  process.env.CAMERA_ROOMS_ENABLED = 'false';
  try {
    const response = await request('/api/camera/guest-rooms', { method: 'POST', body: {}, headers: liveHeaders });
    assert.equal(response.status, 503); assert.deepEqual(response.data, { error: 'CAMERA_DISABLED' });
  } finally { process.env.CAMERA_ROOMS_ENABLED = 'true'; }
});
