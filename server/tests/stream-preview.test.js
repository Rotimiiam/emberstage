import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = ':memory:';
process.env.AUTH_SECRET = 'synthetic-preview-test-secret-not-production';
process.env.APP_BASE_URL = 'http://127.0.0.1:4199';
process.env.ENCRYPTION_SECRET = 'synthetic-preview-encryption-secret-not-production';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const { createStreamPreview, validatePreviewCodecs, installStreamPreviewRoutes } = await import('../src/stream-preview.js');

const name = 'ember_' + 'a'.repeat(48);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const codecs = { streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p' },
  { codec_type: 'audio', codec_name: 'aac', profile: 'LC' }] };
const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.000000,\nseg-0000000000.ts\n';

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'emberstage-preview-test-'));
  let clock = Date.now();
  const sessions = new Map();
  const launches = [];
  const written = new EventEmitter();
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  function session(id = 'ss_test', workspace = 'ws_test', key = name) {
    const row = { id, workspace_id: workspace, status: 'streaming', device_status: 'active',
      suspended: false, canContinue: true, started_at: new Date(clock).toISOString(),
      expires_at: new Date(clock + 3600000).toISOString(), stream_key_hash: digest(key),
      publish_capability_expires_at: new Date(clock - 10000).toISOString() };
    sessions.set(id, row);
    return row;
  }
  session();
  function spawnProcess(command, args, settings) {
    const child = new EventEmitter();
    child.pid = launches.length + 1000;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new PassThrough();
    child.kill = signal => {
      child.signal = signal;
      child.signalCode = signal;
      queueMicrotask(() => child.emit('exit', null, signal));
      return true;
    };
    launches.push({ command, args, settings, child });
    if (args.includes('/usr/bin/ffprobe')) {
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify(options.codecs || codecs));
        child.stdout.end();
        child.exitCode = 0;
        child.emit('exit', 0);
        queueMicrotask(() => child.emit('close', 0));
      });
    } else {
      const directory = path.dirname(args.at(-1));
      Promise.all([fs.writeFile(path.join(directory, 'index.m3u8'), playlist),
        fs.writeFile(path.join(directory, 'seg-0000000000.ts'), Buffer.alloc(188, 0x47))]).then(async () => {
        const date = new Date(clock);
        await fs.utimes(path.join(directory, 'index.m3u8'), date, date);
        resolveReady();
        written.emit('ready');
      });
    }
    return child;
  }
  const manager = createStreamPreview({ enabled: () => true, root, readSession: id => sessions.get(id),
    validateStorage: async () => {}, spawnProcess, ingestBase: () => 'rtmp://127.0.0.1/live',
    now: () => clock, ...options });
  t.after(async () => { await manager.shutdown(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, manager, sessions, session, launches, written, advance: ms => { clock += ms; },
    async start(id = 'ss_test', workspace = 'ws_test', viewer = 'auth_viewer') {
      assert.equal(manager.remember({ sessionId: id, workspaceId: workspace, sourceName: name }), true);
      await manager.start(workspace, id, viewer);
      await ready;
      await manager.tick();
      return manager.status(workspace, viewer);
    } };
}

function response() {
  const res = new PassThrough();
  res.headers = {};
  res.body = Buffer.alloc(0);
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.on('data', data => { res.body = Buffer.concat([res.body, data]); });
  return res;
}

test('disabled runtime is inert: no storage, source custody, process or media URL', async () => {
  const manager = createStreamPreview({ validateStorage: () => assert.fail(), spawnProcess: () => assert.fail() });
  assert.equal(manager.remember({ sessionId: 'ss_test', workspaceId: 'ws_test', sourceName: name }), false);
  assert.deepEqual(manager.status('ws_test', 'auth_viewer'), { enabled: false, state: 'offline', streamId: null, manifestUrl: null });
  await assert.rejects(manager.start('ws_test', 'ss_test', 'auth_viewer'), /PREVIEW_DISABLED/);
  await manager.shutdown();
});

test('two viewers share one private copy-remux; no secrets in filenames or public metadata', async t => {
  const f = await fixture(t);
  const status = await f.start();
  await f.manager.start('ws_test', 'ss_test', 'auth_second');
  assert.equal(status.state, 'ready');
  assert.match(status.manifestUrl, /^\/api\/workspaces\/ws_test\/streams\/ss_test\/preview\/g_[a-f0-9]{24}\/index\.m3u8$/);
  assert.equal(f.launches.length, 2, 'one probe and one shared remux');
  assert.ok(!JSON.stringify(status).includes(name));
  const remux = f.launches[1];
  assert.ok(remux.args.includes('copy'));
  assert.ok(remux.args.includes('delete_segments+temp_file'));
  assert.equal(remux.command, '/usr/bin/prlimit');
  assert.ok(remux.args[0].includes('16777216'));
  assert.ok(remux.args.includes('--core=0:0'), 'secret-bearing children disable core files');
  assert.deepEqual(Object.keys(remux.settings.env).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
  const files = await fs.readdir(f.root);
  assert.equal(files.length, 1);
  assert.match(files[0], /^g_[a-f0-9]{24}$/);
  await assert.rejects(f.manager.start('ws_test', 'ss_test', 'auth_third'), /PREVIEW_CAPACITY/);
});

test('unknown tenant, source hash mismatch and inactive device cannot start a preview', async t => {
  const f = await fixture(t);
  assert.equal(f.manager.remember({ sessionId: 'ss_test', workspaceId: 'ws_other', sourceName: name }), false);
  assert.equal(f.manager.remember({ sessionId: 'ss_test', workspaceId: 'ws_test', sourceName: 'ember_' + 'b'.repeat(48) }), false);
  f.sessions.get('ss_test').device_status = 'revoked';
  assert.equal(f.manager.remember({ sessionId: 'ss_test', workspaceId: 'ws_test', sourceName: name }), false);
  assert.equal(f.launches.length, 0);
});

test('ep_ starting expiry does not revoke an already-admitted live session', async t => {
  const f = await fixture(t);
  const capability = 'ep_' + 'c'.repeat(64);
  f.session('ss_cap', 'ws_test', capability);
  assert.equal(f.manager.remember({ sessionId: 'ss_cap', workspaceId: 'ws_test', sourceName: capability }), true);
  assert.equal(f.manager.status('ws_test', 'viewer').streamId, 'ss_cap');
  // Force the injected clock behind wall time: expiry must not depend on test speed.
  f.advance(-1000);
  f.sessions.get('ss_cap').expires_at = new Date(0).toISOString();
  await f.manager.tick();
  assert.equal(f.manager.status('ws_test', 'viewer').streamId, null);
});

test('idle lease stops worker/cleans media without changing real stream accounting', async t => {
  const f = await fixture(t);
  await f.start();
  f.advance(31000);
  await f.manager.tick();
  assert.equal(f.launches[1].child.signal, 'SIGTERM');
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal(f.manager.status('ws_test', 'auth_viewer').state, 'idle');
  assert.equal(f.sessions.get('ss_test').status, 'streaming');
});

test('authorized manifest and segment delivery is private; traversal and stale generations fail', async t => {
  const f = await fixture(t);
  const status = await f.start();
  const generation = status.manifestUrl.split('/').at(-2);
  const manifest = response();
  await f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'auth_viewer', generation, filename: 'index.m3u8' }, manifest);
  assert.equal(manifest.body.toString(), playlist);
  assert.equal(manifest.headers['Cache-Control'], 'private, no-store');
  assert.equal(manifest.headers['Cross-Origin-Resource-Policy'], 'same-origin');
  const segment = response();
  await f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'auth_viewer', generation, filename: 'seg-0000000000.ts' }, segment);
  assert.equal(segment.body.length, 188);
  assert.equal(segment.headers['Content-Type'], 'video/mp2t');
  await assert.rejects(f.manager.media({ workspaceId: 'ws_other', streamId: 'ss_test', viewer: 'auth_viewer', generation, filename: 'index.m3u8' }, response()), /PREVIEW_NOT_FOUND/);
  await assert.rejects(f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'unknown', generation, filename: 'index.m3u8' }, response()), /PREVIEW_UNAUTHORIZED/);
  await assert.rejects(f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'auth_viewer', generation, filename: '../index.m3u8' }, response()), /PREVIEW_NOT_FOUND/);
  await assert.rejects(f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'auth_viewer', generation: 'g_' + '0'.repeat(24), filename: 'index.m3u8' }, response()), /PREVIEW_NOT_FOUND/);
});

test('revocation removes custody and media but never modifies the source session', async t => {
  const f = await fixture(t);
  await f.start();
  f.sessions.get('ss_test').device_status = 'revoked';
  await f.manager.tick();
  assert.equal(f.manager.status('ws_test', 'auth_viewer').state, 'offline');
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal(f.sessions.get('ss_test').status, 'streaming');
});

test('already-signalled child is reaped immediately; no second exit or leaked spool', async t => {
  const f = await fixture(t);
  await f.start();
  const child = f.launches[1].child;
  child.signalCode = 'SIGXFSZ';
  child.emit('exit', null, 'SIGXFSZ');
  await f.manager.tick();
  await f.manager.shutdown();
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal(f.sessions.get('ss_test').status, 'streaming');
});

test('unexpected remux failures enforce cooldown and a bounded failure window; slots can recover', async t => {
  const f = await fixture(t);
  await f.start();
  for (let attempt = 0; attempt < 3; attempt++) {
    const child = f.launches.at(-1).child;
    child.signalCode = 'SIGXFSZ';
    child.emit('exit', null, 'SIGXFSZ');
    await f.manager.tick();
    assert.deepEqual(await fs.readdir(f.root), []);
    await assert.rejects(f.manager.start('ws_test', 'ss_test', 'auth_viewer'), /PREVIEW_RETRY_LIMIT/);
    f.advance(6000);
    if (attempt === 2) break;
    const next = once(f.written, 'ready');
    await f.manager.start('ws_test', 'ss_test', 'auth_viewer');
    await next;
    await f.manager.tick();
    assert.equal(f.manager.status('ws_test', 'auth_viewer').state, 'ready');
  }
  await assert.rejects(f.manager.start('ws_test', 'ss_test', 'auth_viewer'), /PREVIEW_RETRY_LIMIT/);
  f.advance(60000);
  const next = once(f.written, 'ready');
  await f.manager.start('ws_test', 'ss_test', 'auth_viewer');
  await next;
  await f.manager.tick();
  assert.equal(f.manager.status('ws_test', 'auth_viewer').state, 'ready');
  assert.equal(f.sessions.get('ss_test').status, 'streaming');
});

test('invalid codecs are rejected without a re-encoding fallback', () => {
  validatePreviewCodecs(codecs);
  validatePreviewCodecs({ streams: [codecs.streams[0]] });
  for (const value of [{ streams: [] }, { streams: [{ codec_type: 'video', codec_name: 'hevc', pix_fmt: 'yuv420p' }] },
    { streams: [{ ...codecs.streams[0], pix_fmt: 'yuv420p10le' }] },
    { streams: [codecs.streams[0], { codec_type: 'audio', codec_name: 'mp3' }] }]) {
    assert.throws(() => validatePreviewCodecs(value), /PREVIEW_FORMAT_UNSUPPORTED/);
  }
});

test('public playlist cannot contain a remote URI or encryption key', async t => {
  const f = await fixture(t);
  const status = await f.start();
  const generation = status.manifestUrl.split('/').at(-2);
  await fs.writeFile(path.join(f.root, generation, 'index.m3u8'), '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.invalid/key"\n');
  await assert.rejects(f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'auth_viewer', generation, filename: 'index.m3u8' }, response()), /PREVIEW_MEDIA_INVALID/);
});

test('media rejects symlinks without stopping the real stream', async t => {
  const f = await fixture(t);
  const status = await f.start();
  const generation = status.manifestUrl.split('/').at(-2);
  await fs.symlink(path.join(f.root, generation, 'seg-0000000000.ts'), path.join(f.root, generation, 'seg-0000000001.ts'));
  await assert.rejects(f.manager.media({ workspaceId: 'ws_test', streamId: 'ss_test', viewer: 'auth_viewer', generation, filename: 'seg-0000000001.ts' }, response()));
  await f.manager.tick();
  assert.equal(f.manager.status('ws_test', 'auth_viewer').state, 'unavailable');
  assert.equal(f.sessions.get('ss_test').status, 'streaming');
});

test('private storage refusal never launches a worker or falls back to disk', async t => {
  const f = await fixture(t, { validateStorage: async () => {
    throw Object.assign(new Error('synthetic storage refusal'), { previewCode: 'PREVIEW_STORAGE_UNAVAILABLE' });
  } });
  f.manager.remember({ sessionId: 'ss_test', workspaceId: 'ws_test', sourceName: name });
  await f.manager.start('ws_test', 'ss_test', 'auth_viewer');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.manager.status('ws_test', 'auth_viewer').code, 'PREVIEW_STORAGE_UNAVAILABLE');
  assert.equal(f.launches.length, 0);
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('two global startup slots are reserved before asynchronous storage checks', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { validateStorage: () => gate });
  for (let i = 1; i <= 3; i++) {
    const key = 'ember_' + String(i).repeat(48);
    f.session(`ss_${i}`, `ws_${i}`, key);
    assert.equal(f.manager.remember({ sessionId: `ss_${i}`, workspaceId: `ws_${i}`, sourceName: key }), true);
  }
  await f.manager.start('ws_1', 'ss_1', 'viewer_1');
  await f.manager.start('ws_2', 'ss_2', 'viewer_2');
  await assert.rejects(f.manager.start('ws_3', 'ss_3', 'viewer_3'), /PREVIEW_CAPACITY/);
  release();
  await f.manager.shutdown();
  assert.equal(f.launches.length, 0, 'shutdown fences starts still awaiting storage');
});

test('shutdown cancels deferred startup before a secret-bearing process can spawn', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { validateStorage: () => gate });
  f.manager.remember({ sessionId: 'ss_test', workspaceId: 'ws_test', sourceName: name });
  await f.manager.start('ws_test', 'ss_test', 'auth_viewer');
  const shutdown = f.manager.shutdown();
  release();
  await shutdown;
  assert.equal(f.launches.length, 0);
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('API declarations are web-only owner/operator; foreign origin and device context denied', async () => {
  const routes = [];
  installStreamPreviewRoutes({ addRoute: (...route) => routes.push(route),
    json: (res, body, status = 200) => { res.result = { body, status }; },
    manager: { status: () => assert.fail('must not reach media authority') } });
  assert.equal(routes.length, 3);
  for (const route of routes) assert.deepEqual(route.slice(3), [['owner', 'operator'], true, 'web']);
  const handler = routes[0][2];
  for (const req of [
    { headers: { origin: 'https://evil.invalid' }, authContext: { type: 'web', session: { id: 'viewer' } } },
    { headers: { 'sec-fetch-site': 'same-site' }, authContext: { type: 'web', session: { id: 'viewer' } } },
    { headers: {}, authContext: { type: 'device' } }
  ]) {
    const res = {};
    await handler(req, res);
    assert.equal(res.result.status, 403);
  }
});
