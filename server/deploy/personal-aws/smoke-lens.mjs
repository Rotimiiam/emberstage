#!/usr/bin/env node
// Guest-only integration smoke.  Synthetic configuration is built here;
// production env/database paths are never read.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const supplied = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) =>
  v.startsWith('--') ? (a.push([v.slice(2), all[i + 1]]), a) : a, []));
const root = supplied['runtime-root'];
const smokeRoot = supplied['smoke-root'];
const entrypoint = supplied.entrypoint;
const productionUid = Number(supplied['production-uid']);
if (!root || !smokeRoot || !entrypoint || !Number.isInteger(productionUid)) throw new Error('LENS_SMOKE_PREFLIGHT_BINDING_REQUIRED');
if (!entrypoint.startsWith('src/') || entrypoint.includes('..')) throw new Error('LENS_SMOKE_ENTRYPOINT');
if (process.getuid() === 0 || process.getuid() === productionUid) throw new Error('LENS_SMOKE_UID_ISOLATION');
const runtimeInfo = fs.statSync(smokeRoot);
if (runtimeInfo.uid !== process.getuid() || (runtimeInfo.mode & 0o777) !== 0o700) throw new Error('LENS_SMOKE_RUNTIME_DIR');
const status = fs.readFileSync('/proc/self/status', 'utf8');
if (!/^CapEff:\s+0+$/m.test(status)) throw new Error('LENS_SMOKE_CAPABILITIES');
const route = fs.readFileSync('/proc/self/net/route', 'utf8').trim();
assert.deepEqual(route.split(/\s+/), ['Iface', 'Destination', 'Gateway', 'Flags', 'RefCnt', 'Use', 'Metric', 'Mask', 'MTU', 'Window', 'IRTT']);
const env = { PATH: '/usr/bin:/bin', NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '3199',
  DATABASE_URL: `${smokeRoot}/synthetic.db`, CAMERA_ROOMS_ENABLED: 'true', FAKE_WORKERS: 'true',
  FFMPEG_PATH: '/usr/bin/ffmpeg', ENCRYPTION_SECRET: crypto.randomBytes(32).toString('hex'),
  AUTH_SECRET: crypto.randomBytes(32).toString('hex') };
env.APP_BASE_URL = 'https://live.emberstage.live';
const child = spawn(process.execPath, ['--import',
  'data:text/javascript,globalThis.fetch=async()=>{throw new Error("EXTERNAL_FETCH_BLOCKED")}',
  entrypoint], { cwd: `${root}/server`, stdio: 'ignore', env });
const request = (method, path, body, headers = {}) => new Promise((resolve, reject) => {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const req = http.request({ hostname: '127.0.0.1', port: 3199, path, method,
    headers: { Host: 'live.emberstage.live', Origin: 'https://live.emberstage.live',
      'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(raw), ...headers } }, res => {
    let text = '';
    res.on('data', chunk => {
      text += chunk;
      if (text.length > 65536) { req.destroy(new Error('LENS_SMOKE_RESPONSE_LIMIT')); reject(new Error('LENS_SMOKE_RESPONSE_LIMIT')); }
    });
    res.on('end', () => { let json; try { json = JSON.parse(text); } catch { reject(new Error('LENS_SMOKE_RESPONSE_INVALID')); return; }
      resolve({ status: res.statusCode, json }); });
  });
  req.setTimeout(3000, () => req.destroy(new Error('LENS_SMOKE_TIMEOUT')));
  req.on('error', reject); req.end(raw);
});
const fingerprint = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const sdp = `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\n`;
let success = false;
try {
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try { ready = (await request('GET', '/api/auth/config')).status === 200; } catch {}
    if (ready) break;
    if (child.exitCode !== null) throw new Error('LENS_SMOKE_CHILD_EXITED');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error('LENS_SMOKE_READINESS');
  // The first successful create is retained and used for the complete
  // synthetic route transaction; no customer room or database is reachable.
  const created = await request('POST', '/api/camera/guest-rooms', {});
  assert.equal(created.status, 200);
  const room = created.json.room;
  const operator = `Bearer ${room.operator_capability}`;
  const publisher = new URL(room.join_url).hash.slice('#capability='.length);
  const claim = await request('POST', `/api/camera/rooms/${room.id}/claim`,
    { fingerprint }, { Authorization: `Bearer ${publisher}` });
  assert.equal(claim.status, 200);
  const approved = await request('POST', `/api/camera/rooms/${room.id}/approve`,
    { claim_id: claim.json.claim_id, fingerprint }, { Authorization: operator });
  assert.equal(approved.status, 200);
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/offer`, { sdp },
    { Authorization: `Bearer ${publisher}`, 'x-camera-claim': claim.json.claim_id })).status, 202);
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/answer`, { sdp },
    { Authorization: operator })).status, 202);
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/renew`, {},
    { Authorization: operator })).status, 200);
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/lens-state`,
    { revision: 1, cameras: [{ id: 'front', label: 'Front' }], actual: 'front', result: null },
    { Authorization: `Bearer ${publisher}`, 'x-camera-claim': claim.json.claim_id })).status, 200);
  const firstRead = await request('GET', `/api/camera/rooms/${room.id}/lens-state`, undefined,
    { Authorization: operator });
  assert.deepEqual(firstRead.json, { reported: true, revision: 1,
    cameras: [{ id: 'front', label: 'Front' }], actual: 'front', selection: null });
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/lens-selection`, { target: 'front' },
    { Authorization: operator })).status, 202);
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/lens-state`,
    { revision: 2, cameras: [{ id: 'front', label: 'Front' }], actual: 'front',
      result: { sequence: 1, outcome: 'applied' } },
    { Authorization: `Bearer ${publisher}`, 'x-camera-claim': claim.json.claim_id })).status, 200);
  const acknowledgedRead = await request('GET', `/api/camera/rooms/${room.id}/lens-state`, undefined,
    { Authorization: operator });
  assert.equal(acknowledgedRead.json.selection.outcome, 'applied');
  assert.equal((await request('POST', `/api/camera/rooms/${room.id}/revoke`, {},
    { Authorization: operator })).status, 200);
  success = true;
} finally {
  if (child.exitCode === null) child.kill('SIGTERM');
  if (child.exitCode === null) await Promise.race([once(child, 'exit'), new Promise(r => setTimeout(r, 3000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}
console.log(success ? 'EMBERSTAGE_LENS_ISOLATED_SMOKE_VERIFIED' : 'EMBERSTAGE_LENS_ISOLATED_SMOKE_FAILED');
process.exit(success ? 0 : 1);
