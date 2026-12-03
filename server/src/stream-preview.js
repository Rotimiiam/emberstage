// Private, demand-driven incoming-program monitor. No destination/accounting
// writes: callbacks remain safe while the application's auth writer is fenced.
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import * as db from './db.js';
import { config } from './config.js';
import { getStrictWorkspaceEntitlement } from './entitlements.js';

const ROOT = '/run/emberstage-preview';
const MAX_SPOOL = 64 * 1024 * 1024;
const MAX_SEGMENT = 16 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024;
const SEGMENT = /^seg-\d{10}\.ts$/;
const GENERATION = /^g_[a-f0-9]{24}$/;
const MEDIA = /^(?:index\.m3u8|seg-\d{10}\.ts)$/;
const ID = /^[A-Za-z0-9_-]{1,96}$/;
const validId = value => typeof value === 'string' && ID.test(value);
const MANIFEST_DIRECTIVE = /^#(?:EXTM3U|EXT-X-VERSION:\d+|EXT-X-TARGETDURATION:\d+|EXT-X-MEDIA-SEQUENCE:\d+|EXTINF:\d+(?:\.\d+)?,|EXT-X-DISCONTINUITY|EXT-X-ENDLIST)$/;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const failure = code => Object.assign(new Error(code), { previewCode: code });
const marker = error => error?.previewCode || 'PREVIEW_UNAVAILABLE';

function authoritativeSession(id) {
  const session = db.queryOne(`SELECT s.*, d.status AS device_status FROM stream_sessions s
    JOIN devices d ON d.id = s.device_id AND d.workspace_id = s.workspace_id WHERE s.id = ?`, [id]);
  if (!session) return null;
  const entitlement = getStrictWorkspaceEntitlement(session.workspace_id);
  return { ...session, suspended: entitlement.subscriptionStatus === 'suspended',
    canContinue: entitlement.canStream || (Boolean(session.started_at) && !entitlement.canStream &&
      entitlement.subscriptionStatus !== 'suspended' && Date.parse(entitlement.paidUntil) <= Date.now()) };
}

function sourceIdentityMatches(session, workspaceId, hash) {
  return Boolean(session) && session.workspace_id === workspaceId && session.stream_key_hash === hash;
}

function sourceStillRunning(session) {
  return session.status === 'streaming' && session.device_status === 'active';
}

function sourceStillEntitled(session, now) {
  if (session.suspended || !session.canContinue) return false;
  return Date.parse(session.expires_at) > now;
}

function sessionLive(session, workspaceId, hash, now) {
  if (!sourceIdentityMatches(session, workspaceId, hash)) return false;
  return sourceStillRunning(session) && sourceStillEntitled(session, now);
}

function sourceUrl(base, name) {
  const url = new URL(base);
  if (!loopbackRtmpAddress(url) || !plainLiveApplication(url)) throw failure('PREVIEW_SOURCE_UNAVAILABLE');
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return `${url.href.replace(/\/$/, '')}/${name}`;
}

function loopbackRtmpAddress(url) {
  return url.protocol === 'rtmp:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function plainLiveApplication(url) {
  if (url.username || url.password) return false;
  if (url.search || url.hash) return false;
  return url.pathname === '/live';
}

function validDescriptor({ sessionId, workspaceId, sourceName }) {
  if (!validId(sessionId) || !validId(workspaceId)) return false;
  return typeof sourceName === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(sourceName);
}

function ownedGenerationPath(directory, root) {
  if (!directory || path.dirname(directory) !== root) return false;
  return GENERATION.test(path.basename(directory));
}

function ownedDirectory(stat) {
  if (!stat || !stat.isDirectory()) return false;
  return !stat.isSymbolicLink() && stat.uid === process.getuid();
}

function firstMediaStreams(value) {
  const streams = value?.streams;
  if (!Array.isArray(streams) || streams.length > 16) throw failure('PREVIEW_FORMAT_UNSUPPORTED');
  return { video: streams.find(s => s.codec_type === 'video'), audio: streams.find(s => s.codec_type === 'audio') };
}

function supportedVideo(video) {
  return video?.codec_name === 'h264' && ['yuv420p', 'yuvj420p'].includes(video.pix_fmt);
}

function supportedAudio(audio) {
  if (!audio) return true;
  return audio.codec_name === 'aac' && audio.profile === 'LC';
}

export function validatePreviewCodecs(value) {
  const { video, audio } = firstMediaStreams(value);
  if (!supportedVideo(video) || !supportedAudio(audio)) throw failure('PREVIEW_FORMAT_UNSUPPORTED');
}

function processEnvironment(root) {
  return { PATH: '/usr/bin:/bin', HOME: '/', LANG: 'C', TMPDIR: root };
}

async function privateSpoolDirectory(root) {
  const real = await fs.promises.realpath(root);
  const stat = await fs.promises.lstat(root);
  if (real !== path.resolve(root)) throw failure('PREVIEW_STORAGE_UNAVAILABLE');
  if (!ownedDirectory(stat)) throw failure('PREVIEW_STORAGE_UNAVAILABLE');
  if (stat.mode & 0o077) throw failure('PREVIEW_STORAGE_UNAVAILABLE');
}

async function productionStorage(root) {
  await privateSpoolDirectory(root);
  const space = await fs.promises.statfs(root);
  if (space.type !== 0x01021994) throw failure('PREVIEW_STORAGE_UNAVAILABLE');
  if (space.blocks * space.bsize > MAX_SPOOL) throw failure('PREVIEW_STORAGE_UNAVAILABLE');
}

function safeManifestLine(line) {
  return !line || MANIFEST_DIRECTIVE.test(line) || SEGMENT.test(line);
}

function sanitizedManifest(text) {
  if (!text.startsWith('#EXTM3U\n') || Buffer.byteLength(text) > MAX_MANIFEST) {
    throw failure('PREVIEW_MEDIA_INVALID');
  }
  for (const line of text.trimEnd().split('\n')) {
    if (!safeManifestLine(line)) throw failure('PREVIEW_MEDIA_INVALID');
  }
  return text;
}

function childExit(child) {
  if (!child.pid) return Promise.resolve();
  if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve();
  if (child.signalCode !== null && child.signalCode !== undefined) return Promise.resolve();
  return new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', () => { if (!child.pid) resolve(); });
  });
}

async function terminate(child) {
  if (!child) return;
  const exited = childExit(child);
  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* never log argv */ } }, 2000);
  let deadline;
  const timeout = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(failure('PREVIEW_STOP_FAILED')), 4000);
    deadline.unref?.();
  });
  timer.unref?.();
  try {
    try { child.kill('SIGTERM'); } catch { /* await proof, otherwise retain the slot */ }
    await Promise.race([exited, timeout]);
  } finally { clearTimeout(timer); clearTimeout(deadline); }
}

function readProbeOutput(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    let settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { reject(error); return; }
      try { validatePreviewCodecs(JSON.parse(data.toString('utf8'))); resolve(); }
      catch (invalid) { reject(failure(marker(invalid))); }
    }
    function abort(code) {
      void terminate(child).catch(() => {});
      finish(failure(code));
    }
    const timer = setTimeout(() => abort('PREVIEW_START_TIMEOUT'), timeoutMs);
    timer.unref?.();
    child.stdout.on('data', part => {
      if (settled) return;
      if (data.length + part.length > MAX_MANIFEST) { abort('PREVIEW_FORMAT_UNSUPPORTED'); return; }
      data = Buffer.concat([data, part]);
    });
    child.once('error', () => finish(failure('PREVIEW_UNAVAILABLE')));
    child.once('close', code => finish(code === 0 ? null : failure('PREVIEW_FORMAT_UNSUPPORTED')));
  });
}

async function deliverMediaFile(file, filename, res, signal) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (filename === 'index.m3u8') {
    const body = sanitizedManifest(await file.readFile('utf8'));
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.end(body);
    return;
  }
  const stat = await file.stat();
  res.setHeader('Content-Type', 'video/mp2t');
  res.setHeader('Content-Length', stat.size);
  await pipeline(file.createReadStream({ autoClose: false, highWaterMark: 65536 }), res, { signal });
}

export function createStreamPreview({ enabled = () => false, root = ROOT,
  readSession = authoritativeSession, validateStorage = productionStorage,
  spawnProcess = spawn, ingestBase = () => config.CONTRIBUTION_INGEST_URL,
  now = Date.now, leaseMs = 30000, startupMs = 15000, stallMs = 12000 } = {}) {
  const sources = new Map();
  let sweep = null;
  let closing = false;
  let transfers = 0;
  const slots = new Set();

  function current(source) {
    return Boolean(source) && !source.closed &&
      sessionLive(readSession(source.id), source.workspaceId, source.hash, now());
  }

  function sourceFor(workspaceId, id) {
    const source = sources.get(id);
    if (!source || source.workspaceId !== workspaceId || !current(source)) {
      throw failure('PREVIEW_NOT_FOUND');
    }
    return source;
  }

  function expireLeases(source) {
    for (const [viewer, expiry] of source.leases) if (expiry <= now()) source.leases.delete(viewer);
  }

  function representation(source, viewer) {
    if (!source) return { enabled: enabled(), state: 'offline', streamId: null, manifestUrl: null };
    expireLeases(source);
    const ready = source.state === 'ready' && source.leases.has(viewer);
    return { enabled: true, state: source.state, streamId: source.id,
      manifestUrl: ready ? `/api/workspaces/${source.workspaceId}/streams/${source.id}/preview/${source.generation}/index.m3u8` : null,
      ...(source.code ? { code: source.code } : {}) };
  }

  async function cleanDirectory(directory) {
    if (!ownedGenerationPath(directory, root)) return;
    const stat = await fs.promises.lstat(directory).catch(() => null);
    if (!ownedDirectory(stat)) return;
    await fs.promises.rm(directory, { recursive: true, force: true });
  }

  function stopWorker(source) {
    if (source.stopping) return source.stopping;
    source.cancelled = true;
    source.run = null;
    for (const controller of source.readers) controller.abort();
    source.stopping = (async () => {
      const child = source.child;
      await terminate(child);
      if (source.child === child) source.child = null;
      await cleanDirectory(source.directory);
      source.directory = null;
      source.generation = null;
      source.state = 'idle';
      if (!source.starting) slots.delete(source);
    })().finally(() => { source.stopping = null; });
    return source.stopping;
  }

  async function forget(id) {
    const source = sources.get(id);
    if (!source) return;
    source.closed = true;
    source.name = null;
    await stopWorker(source);
    sources.delete(id);
    if (!sources.size && sweep) { clearInterval(sweep); sweep = null; }
  }

  function recordFailure(source, code) {
    if (!source.run || source.lastFailedRun === source.run) return;
    if (code === 'PREVIEW_NOT_FOUND') return;
    source.lastFailedRun = source.run;
    source.failedAt = source.failedAt.filter(time => time > now() - 60000);
    source.failedAt.push(now());
    source.retryAfter = now() + 5000;
  }

  async function failWorker(source, code) {
    const cancelled = code === 'PREVIEW_NOT_FOUND' && !source.run;
    recordFailure(source, code);
    try {
      await stopWorker(source);
      source.state = cancelled ? 'idle' : 'unavailable';
      source.code = cancelled ? null : code;
    } catch {
      source.state = 'unavailable';
      source.code = 'PREVIEW_STOP_FAILED';
    }
  }

  function inspectFile(stat, maximum) {
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.size > maximum) {
      throw failure('PREVIEW_MEDIA_INVALID');
    }
  }

  async function openMedia(source, filename) {
    if (!MEDIA.test(filename) || !source.directory) throw failure('PREVIEW_NOT_FOUND');
    const file = await fs.promises.open(path.join(source.directory, filename), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { inspectFile(await file.stat(), filename === 'index.m3u8' ? MAX_MANIFEST : MAX_SEGMENT); return file; }
    catch (error) { await file.close(); throw error; }
  }

  async function spoolFileSize(source, name) {
    if (!/^(?:index\.m3u8|seg-\d{10}\.ts)(?:\.tmp)?$/.test(name)) throw failure('PREVIEW_MEDIA_INVALID');
    const stat = await fs.promises.lstat(path.join(source.directory, name)).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return 0;
    inspectFile(stat, name.startsWith('index') ? MAX_MANIFEST : MAX_SEGMENT);
    return stat.size;
  }

  async function inspectSpoolBounds(source) {
    const names = await fs.promises.readdir(source.directory);
    if (names.length > 20) throw failure('PREVIEW_STORAGE_LIMIT');
    let bytes = 0;
    for (const name of names) bytes += await spoolFileSize(source, name);
    if (bytes > MAX_SPOOL / 2) throw failure('PREVIEW_STORAGE_LIMIT');
    const space = await fs.promises.statfs(root);
    if (space.bavail * space.bsize < 2 * 1024 * 1024) throw failure('PREVIEW_STORAGE_LIMIT');
  }

  async function inspectManifest(source) {
    const file = await openMedia(source, 'index.m3u8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (file) {
      try {
        sanitizedManifest(await file.readFile('utf8'));
        const stat = await file.stat();
        if (now() - stat.mtimeMs < stallMs) source.state = 'ready';
        else throw failure('PREVIEW_STALLED');
      } finally { await file.close(); }
    } else if (now() - source.startedAt > startupMs) throw failure('PREVIEW_START_TIMEOUT');
  }

  async function inspectSpool(source) {
    await inspectSpoolBounds(source);
    await inspectManifest(source);
  }

  async function tickSource(source) {
    if (!current(source)) { await forget(source.id); return; }
    expireLeases(source);
    if (!source.leases.size && (source.child || source.starting)) { await stopWorker(source); return; }
    if (source.cancelled && source.child) { await stopWorker(source); return; }
    if (source.child && source.directory && !source.stopping) await inspectSpool(source);
  }

  async function tick() {
    for (const source of sources.values()) {
      try { await tickSource(source); }
      catch (error) { await failWorker(source, marker(error)); }
    }
  }

  function startSweep() {
    if (sweep) return;
    let busy = false;
    sweep = setInterval(async () => {
      if (busy) return;
      busy = true;
      try { await tick(); } finally { busy = false; }
    }, 1000);
    sweep.unref?.();
  }

  function remember({ sessionId, workspaceId, sourceName }) {
    if (!enabled() || closing) return false;
    if (!validDescriptor({ sessionId, workspaceId, sourceName })) return false;
    const hash = sha(sourceName);
    if (!sessionLive(readSession(sessionId), workspaceId, hash, now())) return false;
    if (sources.has(sessionId)) return sources.get(sessionId).hash === hash;
    if (sources.size >= 128) return false;
    sources.set(sessionId, { id: sessionId, workspaceId, name: sourceName, hash, state: 'idle',
      leases: new Map(), readers: new Set(), child: null, directory: null, generation: null, failedAt: [] });
    startSweep();
    return true;
  }

  function status(workspaceId, viewer) {
    if (!enabled() || closing) return { enabled: false, state: 'offline', streamId: null, manifestUrl: null };
    const source = [...sources.values()].find(s => s.workspaceId === workspaceId && current(s));
    return representation(source, viewer);
  }

  function launch(command, args) {
    return spawnProcess('/usr/bin/prlimit', [`--fsize=${MAX_SEGMENT}:${MAX_SEGMENT}`,
      '--data=134217728:134217728', '--as=536870912:536870912', '--core=0:0', '--', command, ...args],
      { stdio: ['ignore', 'pipe', 'ignore'], env: processEnvironment(root) });
  }

  async function probe(source, url) {
    const child = launch('/usr/bin/ffprobe', ['-v', 'error', '-rw_timeout', '5000000',
      '-read_intervals', '%+1', '-show_streams', '-of', 'json', url]);
    source.child = child;
    return readProbeOutput(child, startupMs);
  }

  function runCurrent(source, run) {
    if (closing || source.run !== run) return false;
    return current(source);
  }

  function launchRemux(source, url) {
    const generation = source.generation;
    const child = launch(config.FFMPEG_PATH, ['-hide_banner', '-loglevel', 'error', '-nostats',
      '-rw_timeout', '5000000', '-rtmp_live', 'live', '-i', url,
      '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
      '-sn', '-dn', '-c', 'copy', '-f', 'hls', '-hls_segment_type', 'mpegts',
      '-hls_time', '2', '-hls_list_size', '6', '-hls_delete_threshold', '2',
      '-hls_flags', 'delete_segments+temp_file', '-hls_segment_filename',
      path.join(source.directory, 'seg-%010d.ts'), path.join(source.directory, 'index.m3u8')]);
    source.child = child;
    child.stdout.resume();
    const stopped = () => {
      if (!source.cancelled && source.generation === generation) void failWorker(source, 'PREVIEW_UNAVAILABLE');
    };
    child.once('error', stopped);
    child.once('exit', stopped);
  }

  async function startWorker(source, run) {
    await validateStorage(root);
    if (!runCurrent(source, run)) throw failure('PREVIEW_NOT_FOUND');
    const url = sourceUrl(ingestBase(), source.name);
    await probe(source, url);
    source.child = null;
    if (!runCurrent(source, run)) throw failure('PREVIEW_NOT_FOUND');
    const generation = `g_${crypto.randomBytes(12).toString('hex')}`;
    const directory = path.join(root, generation);
    await fs.promises.mkdir(directory, { mode: 0o700 });
    if (!runCurrent(source, run)) {
      await cleanDirectory(directory);
      throw failure('PREVIEW_NOT_FOUND');
    }
    source.generation = generation;
    source.directory = directory;
    source.startedAt = now();
    launchRemux(source, url);
  }

  function leaseViewer(source, viewer) {
    if (!validId(viewer)) throw failure('PREVIEW_UNAUTHORIZED');
    expireLeases(source);
    if (!source.leases.has(viewer) && source.leases.size >= 2) throw failure('PREVIEW_CAPACITY');
    source.leases.set(viewer, now() + leaseMs);
  }

  function reserveWorker(source, viewer) {
    if (source.stopping || slots.size >= 2) {
      source.leases.delete(viewer);
      throw failure('PREVIEW_CAPACITY');
    }
    source.failedAt = source.failedAt.filter(time => time > now() - 60000);
    if (source.failedAt.length >= 3 || (source.retryAfter && now() < source.retryAfter)) throw failure('PREVIEW_RETRY_LIMIT');
    source.state = 'starting';
    source.code = null;
    source.cancelled = false;
    source.run = Symbol('preview-run');
    slots.add(source);
  }

  async function start(workspaceId, id, viewer) {
    if (!enabled() || closing) throw failure('PREVIEW_DISABLED');
    const source = sourceFor(workspaceId, id);
    leaseViewer(source, viewer);
    if (source.starting || source.child) return representation(source, viewer);
    reserveWorker(source, viewer);
    source.starting = startWorker(source, source.run).catch(async error => {
      await failWorker(source, marker(error));
    }).finally(() => { source.starting = null; if (!source.child && !source.stopping) slots.delete(source); });
    return representation(source, viewer);
  }

  function mediaSource(request) {
    const { workspaceId, streamId, generation, filename } = request;
    const source = sourceFor(workspaceId, streamId);
    if (!GENERATION.test(generation) || generation !== source.generation) throw failure('PREVIEW_NOT_FOUND');
    if (!MEDIA.test(filename) || source.state !== 'ready' || source.cancelled) throw failure('PREVIEW_NOT_FOUND');
    return source;
  }

  function beginMediaRead(source, viewer, res) {
    expireLeases(source);
    if (!source.leases.has(viewer)) throw failure('PREVIEW_UNAUTHORIZED');
    if (transfers >= 12 || source.readers.size >= 6) throw failure('PREVIEW_CAPACITY');
    source.leases.set(viewer, now() + leaseMs);
    const controller = new AbortController();
    source.readers.add(controller);
    transfers++;
    const timer = setTimeout(() => controller.abort(), 8000);
    timer.unref?.();
    res.once('close', () => controller.abort());
    return { controller, timer };
  }

  async function media(request, res) {
    const { viewer, generation, filename } = request;
    const source = mediaSource(request);
    const { controller, timer } = beginMediaRead(source, viewer, res);
    let file;
    try {
      file = await openMedia(source, filename);
      if (controller.signal.aborted || !current(source) || source.generation !== generation) {
        throw failure('PREVIEW_NOT_FOUND');
      }
      await deliverMediaFile(file, filename, res, controller.signal);
    } finally {
      clearTimeout(timer);
      try { await file?.close(); }
      finally { source.readers.delete(controller); transfers--; }
    }
  }

  async function shutdown() {
    closing = true;
    if (sweep) { clearInterval(sweep); sweep = null; }
    const pending = [...sources.values()].map(source => source.starting).filter(Boolean);
    await Promise.all([...sources.keys()].map(forget));
    await Promise.allSettled(pending);
  }

  return { remember, forget, status, start, media, shutdown, tick };
}

export const streamPreview = createStreamPreview({ enabled: () => config.STREAM_PREVIEW_ENABLED === true });

function previewOrigin(req) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (origin && origin !== new URL(config.APP_BASE_URL).origin) throw failure('PREVIEW_ORIGIN_DENIED');
  if (site && !['same-origin', 'none'].includes(site)) throw failure('PREVIEW_ORIGIN_DENIED');
}

function previewViewer(req) {
  if (req.authContext?.type !== 'web') throw failure('PREVIEW_UNAUTHORIZED');
  const viewer = req.authContext.session?.id;
  if (!viewer) throw failure('PREVIEW_UNAUTHORIZED');
  return viewer;
}

function previewError(res, error, json) {
  if (res.headersSent) { res.destroy(); return; }
  const code = marker(error);
  const status = code === 'PREVIEW_NOT_FOUND' ? 404 :
    ['PREVIEW_ORIGIN_DENIED', 'PREVIEW_UNAUTHORIZED'].includes(code) ? 403 : 503;
  json(res, { error: code }, status);
}

export function installStreamPreviewRoutes({ addRoute, json, manager = streamPreview }) {
  const roles = ['owner', 'operator'];
  function wrap(action) {
    return async (req, res) => {
      try {
        previewOrigin(req);
        await action(req, res, previewViewer(req));
      } catch (error) { previewError(res, error, json); }
    };
  }
  addRoute('GET', '/api/workspaces/:workspaceId/streams/preview', wrap((req, res, viewer) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return json(res, { success: true, preview: manager.status(req.workspaceId, viewer) });
  }), roles, true, 'web');
  addRoute('POST', '/api/workspaces/:workspaceId/streams/:streamId/preview/start', wrap(async (req, res, viewer) => {
    const preview = await manager.start(req.workspaceId, req.params.streamId, viewer);
    return json(res, { success: true, preview }, preview.state === 'ready' ? 200 : 202);
  }), roles, true, 'web');
  addRoute('GET', '/api/workspaces/:workspaceId/streams/:streamId/preview/:generation/:filename', wrap((req, res, viewer) =>
    manager.media({ workspaceId: req.workspaceId, streamId: req.params.streamId, viewer,
      generation: req.params.generation, filename: req.params.filename }, res)
  ), roles, true, 'web');
}
