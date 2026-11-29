import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { CameraRooms, installCameraRoutes } from '../src/camera-rooms.js';

process.env.CAMERA_ROOMS_ENABLED = 'true';
const origin = 'https://live.emberstage.live';
const fingerprint = Array(32).fill('AB').join(':');
function fixture() {
  const store = new CameraRooms({ now: () => 1000 }), routes = [];
  installCameraRoutes({ store, config: {},
    addRoute: (method, path, handler) => routes.push({ method, regex: new RegExp(`^${path.replace(':id', '([^/]+)')}$`), handler }),
    authAndAuthorize: () => assert.fail('Guest camera must not authenticate an account'),
    deviceActive: () => assert.fail('Guest camera must not inspect paired devices'),
    json: (res, data, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data)); }
  });
  async function send(url, { method = 'GET', body, headers = {} } = {}) {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    req.method = method; req.url = url;
    req.headers = { host: 'live.emberstage.live', origin, ...headers };
    req.socket = { encrypted: true, remoteAddress: '192.0.2.1' };
    const path = new URL(url, origin).pathname;
    const route = routes.find(r => r.method === method && r.regex.test(path));
    assert.ok(route); req.params = { id: route.regex.exec(path)[1] };
    const res = { status: 0, headers: {}, body: '', writeHead(status, headers = {}) { this.status = status; this.headers = headers; }, end(body) { this.body = String(body); } };
    await route.handler(req, res);
    if (res.headers['Content-Type']?.includes('json')) res.data = JSON.parse(res.body);
    return res;
  }
  return { send };
}

test('browser publisher source is removed and the landing contains only a native APK install action', () => {
  assert.equal(existsSync(new URL('../public/camera.js', import.meta.url)), false);
  const page = readFileSync(new URL('../public/camera.html', import.meta.url), 'utf8');
  assert.ok(!/<script|<video|getUserMedia|RTCPeerConnection|id="start"/.test(page));
  assert.match(page, /Android prototype\. Not a store app\./);
  assert.match(page, /https:\/\/github\.com\/Rotimiiam\/emberstage\/releases\/download\/camera-prototype-v0\.2\/Emberstage-Camera\.apk/);
  assert.match(page, /rel="noreferrer"/);
});
test('retired browser script returns 410 without capability, cookie, or device authority', async () => {
  const response = await fixture().send('/camera/camera.js', { headers: { origin: undefined } });
  assert.equal(response.status, 410);
  assert.deepEqual(response.data, { error: 'CAMERA_WEB_RETIRED' });
});
test('native install brand is served on the existing camera path, not the disabled live root', async () => {
  const response = await fixture().send('/camera/brand.svg', { headers: { origin: undefined } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['Content-Type'], 'image/svg+xml');
  assert.equal(response.body, readFileSync(new URL('../../assets/brand/emberstage-logo.svg', import.meta.url), 'utf8'));
  assert.equal(response.headers['Permissions-Policy'], 'camera=(), microphone=()');
});
test('native publisher still claims, waits for exact approval and posts one offer', async () => {
  const { send } = fixture();
  const room = (await send('/api/camera/guest-rooms', { method: 'POST', body: {} })).data.room;
  const capability = new URLSearchParams(new URL(room.join_url).hash.slice(1)).get('capability');
  const base = `/api/camera/rooms/${room.id}`;
  const pub = { authorization: `Bearer ${capability}` };
  const claim = (await send(`${base}/claim`, { method: 'POST', body: { fingerprint }, headers: pub })).data;
  const claimed = { ...pub, 'x-camera-claim': claim.claim_id };
  const pending = await send(`${base}/answer`, { headers: claimed });
  assert.equal(pending.status, 409); assert.equal(pending.data.error, 'CAMERA_NOT_APPROVED');
  assert.equal((await send(`${base}/status`, { headers: claimed })).status, 401);
  assert.equal((await send(`${base}/approve`, { method: 'POST', body: claim, headers: claimed })).status, 401);
  const operator = { authorization: `Bearer ${room.operator_capability}` };
  assert.equal((await send(`${base}/approve`, { method: 'POST', body: claim, headers: operator })).status, 200);
  assert.deepEqual((await send(`${base}/answer`, { headers: claimed })).data, { sdp: null });
  const sdp = `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n`;
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp }, headers: claimed })).status, 202);
  assert.equal((await send(`${base}/offer`, { method: 'POST', body: { sdp }, headers: claimed })).status, 409);
});
