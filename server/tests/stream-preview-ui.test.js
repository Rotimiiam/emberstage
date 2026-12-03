import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/app.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
// Execute the actual SPA functions; skip only DOM startup and the unrelated WebGL shader.
const controller = source.slice(0, source.indexOf("document.addEventListener('DOMContentLoaded', init);"));
const manifest = (generation = 'a'.repeat(24), stream = 's1', workspace = 'w1') =>
  `/api/workspaces/${workspace}/streams/${stream}/preview/g_${generation}/index.m3u8`;
const payload = (state, extra = {}) => ({ preview: { enabled: true, state, streamId: 's1', manifestUrl: null, ...extra } });

function harness({ responses = [], safari = false, supported = true } = {}) {
  const nodes = new Map();
  const requests = [];
  const timers = new Map();
  const instances = [];
  let timerId = 0;
  function node() {
    return {
      style: {}, dataset: {}, attrs: {}, listeners: {}, hidden: false, textContent: '',
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(key, value) { this.attrs[key] = value; },
      removeAttribute(key) { delete this.attrs[key]; if (key === 'src') this.src = ''; },
      addEventListener(key, callback) { this.listeners[key] = callback; },
      removeEventListener(key, callback) { if (this.listeners[key] === callback) delete this.listeners[key]; },
      querySelector() { return null; }, querySelectorAll() { return []; }, focus() {}
    };
  }
  const video = Object.assign(node(), {
    muted: true, volume: 0, paused: true, videoWidth: 0, readyState: 0, loadCount: 0,
    pause() { this.paused = true; }, load() { this.loadCount++; },
    play() { this.paused = false; return Promise.resolve(); },
    canPlayType() { return safari ? 'probably' : ''; }
  });
  nodes.set('live-preview', video);
  const app = node(); app.style.display = 'grid'; nodes.set('app-view', app);
  class Hls {
    static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
    static isSupported() { return supported; }
    constructor(config) { this.config = config; this.events = {}; instances.push(this); }
    on(event, callback) { this.events[event] = callback; }
    attachMedia(media) { this.media = media; }
    loadSource(url) { this.source = url; }
    stopLoad() { this.stopped = true; }
    destroy() { this.destroyed = true; }
  }
  const document = {
    visibilityState: 'visible', activeElement: node(),
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
    addEventListener() {}, querySelectorAll() { return []; }
  };
  const window = { location: { origin: 'https://portal.test', href: 'https://portal.test/app' },
    navigator: { userAgent: safari ? 'Version/18.0 Safari/605.1.15' : 'Chrome/140.0' }, Hls };
  const context = vm.createContext({ window, document, URL, URLSearchParams, AbortController,
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }, setInterval() {}, clearInterval() {}, console,
    async mockApi(method, path, body, options) {
      requests.push({ method, path, body, signal: options?.signal });
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return typeof response === 'function' ? response() : response;
    }
  });
  vm.runInContext(controller, context);
  const run = code => vm.runInContext(code, context);
  run(`apiCall = mockApi; syncLoader = () => {}; state.user = { id: 'u1' }; state.activeWorkspaceId = 'w1';
    state.activeWorkspaceRole = 'owner'; state.ui.activeView = 'overview';
    state.setup = { preview: { enabled: true }, stream: null, destinations: [], devices: [] };`);
  return { run, nodes, video, requests, timers, instances, document, context,
    async settle() { for (let i = 0; i < 12; i++) await Promise.resolve(); },
    async poll() {
      const entry = [...timers.entries()].find(([, timer]) => timer.fn.name === 'pollIncomingPreview');
      assert.ok(entry, 'expected a scheduled status poll');
      timers.delete(entry[0]); await entry[1].fn();
    }
  };
}

test('preview source is source-free, muted, inline, with local vendor loaded before SPA', () => {
  const video = html.match(/<video\b[^>]*id="live-preview"[^>]*>/)[0];
  assert.match(video, /muted playsinline preload="none"/);
  assert.doesNotMatch(video, /\bsrc=|poster=|autoplay/);
  assert.ok(html.indexOf('/app/hls.light.min.js') < html.indexOf('/app/app.js'));
  assert.match(html, /Preview audio affects only this player, not your outgoing stream/);
  assert.match(css, /\.incoming-preview \.player-frame \{ aspect-ratio: 16 \/ 9; max-height: none/);
});

test('old/disabled configuration, finance, hidden document and other views make zero preview requests', async () => {
  for (const condition of ["delete state.setup.preview", "state.setup.preview.enabled = false",
    "state.activeWorkspaceRole = 'finance'", "document.visibilityState = 'hidden'", "state.ui.activeView = 'devices'", 'state.user = null',
    "document.getElementById('app-view').style.display = 'none'"]) {
    const p = harness(); p.run(condition); p.run('syncIncomingPreview(); syncIncomingPreview();');
    await p.settle(); assert.equal(p.requests.length, 0, condition);
  }
});

test('manifest accepts only exact workspace/stream, relative generation path with no query/hash', () => {
  const p = harness();
  assert.equal(p.run(`validPreviewManifest('${manifest()}', 'w1', 's1')`), manifest());
  for (const value of [manifest() + '?token=x', manifest() + '#x', 'https://portal.test' + manifest(),
    'https://evil.test' + manifest(), '//evil.test' + manifest(), manifest('a'.repeat(23)),
    manifest('A'.repeat(24)), manifest('a'.repeat(24), 'other'), manifest('a'.repeat(24), 's1', 'other'),
    manifest().replace('/g_', '/../g_'), '/app/index.m3u8']) {
    assert.equal(p.run(`validPreviewManifest(${JSON.stringify(value)}, 'w1', 's1')`), '', value);
  }
});

test('offline status does not start CPU or attach media; repeated initialization is deduplicated', async () => {
  const p = harness({ responses: [payload('offline', { streamId: null })] });
  p.run('syncIncomingPreview(); syncIncomingPreview();'); await p.settle();
  assert.deepEqual(p.requests.map(r => r.method), ['GET']);
  assert.equal(p.instances.length, 0);
  assert.equal(p.run('incomingPreview.phase'), 'offline');
});

test('ready requires a start lease and actual decoded playing video, not manifest parsing', async () => {
  const ready = payload('ready', { manifestUrl: manifest() });
  const p = harness({ responses: [ready, ready] }); p.run('syncIncomingPreview()'); await p.settle();
  assert.deepEqual(p.requests.map(r => r.method), ['GET', 'POST']);
  assert.deepEqual(JSON.parse(JSON.stringify(p.requests[1].body)), {});
  assert.equal(p.requests[1].path, '/api/workspaces/w1/streams/s1/preview/start');
  assert.equal(p.run('incomingPreview.phase'), 'loading');
  p.instances[0].events.manifest(); await p.settle();
  assert.equal(p.run('incomingPreview.phase'), 'loading');
  p.video.readyState = 4; p.video.videoWidth = 1280; p.video.listeners.playing();
  assert.equal(p.run('incomingPreview.phase'), 'playing');
  assert.equal(p.video.muted, true);
  assert.equal(p.video.volume, 0);
  assert.equal(p.instances[0].config.maxBufferLength, 12);
});

test('HLS media requests are bounded and may not escape their same-origin generation directory', async () => {
  const ready = payload('ready', { manifestUrl: manifest() });
  const p = harness({ responses: [ready, ready] }); p.run('syncIncomingPreview()'); await p.settle();
  const config = p.instances[0].config;
  assert.equal(config.fragLoadPolicy.default.errorRetry.maxNumRetry, 1);
  const xhr = {}; config.xhrSetup(xhr, `https://portal.test${manifest().replace('index.m3u8', 'segment_1.ts')}`);
  assert.equal(xhr.withCredentials, false);
  for (const url of ['https://evil.test/seg.ts', 'https://portal.test/api/other.ts', manifest() + '?x=1']) {
    assert.throws(() => config.xhrSetup({}, url), /Invalid preview media URL/);
  }
});

test('pause destroys HLS and unloads media; resume acquires a fresh lease', async () => {
  const ready = payload('ready', { manifestUrl: manifest() });
  const p = harness({ responses: [ready, ready, ready, ready] }); p.run('syncIncomingPreview()'); await p.settle();
  p.run('toggleIncomingPreview()'); assert.equal(p.run('incomingPreview.phase'), 'paused');
  assert.equal(p.instances[0].destroyed, true); assert.equal(p.instances[0].stopped, true);
  assert.equal(p.timers.size, 0);
  p.run('toggleIncomingPreview()'); await p.settle();
  assert.equal(p.requests.filter(r => r.method === 'POST').length, 2);
  assert.equal(p.instances.length, 2);
});

test('Safari uses native HLS and pause clears src/load, not video.pause alone', async () => {
  const ready = payload('ready', { manifestUrl: manifest() });
  const p = harness({ responses: [ready, ready], safari: true }); p.run('syncIncomingPreview()'); await p.settle();
  assert.equal(p.instances.length, 0); assert.equal(p.video.src, manifest());
  const before = p.video.loadCount; p.run('toggleIncomingPreview()');
  assert.equal(p.video.src, ''); assert.ok(p.video.loadCount > before);
  assert.equal(p.run('incomingPreview.phase'), 'paused');
});

test('generation changes recreate player and lease without inferring destination publication', async () => {
  const first = payload('ready', { manifestUrl: manifest() });
  const next = payload('ready', { manifestUrl: manifest('b'.repeat(24)) });
  const p = harness({ responses: [first, first, next, next] }); p.run('syncIncomingPreview()'); await p.settle();
  await p.poll(); assert.equal(p.instances[0].destroyed, true);
  assert.equal(p.instances[1].source, manifest('b'.repeat(24)));
  assert.equal(p.requests.filter(r => r.method === 'POST').length, 2);
  assert.equal(p.run('state.setup.destinations.length'), 0);
  p.instances[0].events.error('error', { fatal: true });
  assert.notEqual(p.run('incomingPreview.phase'), 'unavailable', 'old generation error must not destroy the new player');
});

test('decoded-frame callback is required where supported, with a bounded startup watchdog', async () => {
  const ready = payload('ready', { manifestUrl: manifest() });
  const p = harness({ responses: [ready, ready] });
  let decoded;
  p.video.requestVideoFrameCallback = callback => { decoded = callback; return 1; };
  p.video.cancelVideoFrameCallback = () => {};
  p.run('syncIncomingPreview()'); await p.settle();
  p.instances[0].events.manifest(); await p.settle();
  p.video.readyState = 4; p.video.videoWidth = 1280;
  p.video.listeners.timeupdate(); assert.equal(p.run('incomingPreview.phase'), 'loading');
  p.video.listeners.playing(); assert.equal(p.run('incomingPreview.phase'), 'loading');
  decoded(); assert.equal(p.run('incomingPreview.phase'), 'playing');
  assert.equal([...p.timers.values()].some(timer => timer.delay === 30000), false);
  p.video.listeners.waiting();
  assert.equal(p.run('incomingPreview.phase'), 'buffering');
  const watchdog = [...p.timers.values()].find(timer => timer.delay === 30000);
  assert.ok(watchdog); watchdog.fn();
  assert.equal(p.run('incomingPreview.phase'), 'unavailable');
  assert.equal(p.instances[0].destroyed, true);
});

test('in-flight status is aborted on leaving and a late response cannot attach media', async () => {
  let resolve;
  const p = harness({ responses: [() => new Promise(done => { resolve = done; })] });
  p.run('syncIncomingPreview()'); await p.settle();
  p.run("state.ui.activeView = 'devices'; syncIncomingPreview()");
  assert.equal(p.requests[0].signal.aborted, true);
  resolve(payload('ready', { manifestUrl: manifest() })); await p.settle();
  assert.equal(p.instances.length, 0); assert.equal(p.requests.length, 1);
});

test('autoplay rejection unloads playback and shows paused with explicit resume', async () => {
  const ready = payload('ready', { manifestUrl: manifest() });
  const p = harness({ responses: [ready, ready] });
  p.video.play = () => { throw new Error('autoplay denied'); };
  p.run('syncIncomingPreview()'); await p.settle();
  p.instances[0].events.manifest(); await p.settle();
  assert.equal(p.run('incomingPreview.phase'), 'paused');
  assert.equal(p.instances[0].destroyed, true); assert.equal(p.video.src, '');
  assert.equal(p.timers.size, 0); assert.equal(p.nodes.get('preview-play').textContent, 'Resume preview');
});

test('starting status polling is capped without repeat start mutations', async () => {
  const responses = [payload('idle'), ...Array.from({ length: 31 }, () => payload('starting'))];
  const p = harness({ responses }); p.run('syncIncomingPreview()'); await p.settle();
  for (let index = 0; index < 29; index++) await p.poll();
  assert.equal(p.run('incomingPreview.phase'), 'unavailable');
  assert.equal(p.requests.filter(request => request.method === 'POST').length, 1);
  assert.equal(p.timers.size, 0);
});

test('visibility/view/logout/workspace/session changes tear down and invalidate stale callbacks', async () => {
  for (const change of ["document.visibilityState = 'hidden'", "state.ui.activeView = 'broadcasts'",
    'state.user = null', "state.activeWorkspaceId = 'other'", "state.user = { id: 'u2' }"] ) {
    const ready = payload('ready', { manifestUrl: manifest() });
    const p = harness({ responses: [ready, ready, payload('offline', { streamId: null })] });
    p.run('syncIncomingPreview()'); await p.settle();
    const old = p.instances[0].events.manifest;
    p.run(change + '; syncIncomingPreview();'); await p.settle();
    assert.equal(p.instances[0].destroyed, true, change);
    old(); assert.notEqual(p.run('incomingPreview.phase'), 'playing');
  }
});

test('terminal denial, unsupported HLS and invalid manifest fail closed with no background retry', async () => {
  for (const setup of [{ responses: [Object.assign(new Error('denied'), { status: 403 })] },
    { supported: false, responses: [payload('ready', { manifestUrl: manifest() }), payload('ready', { manifestUrl: manifest() })] },
    { responses: [payload('ready', { manifestUrl: manifest() }), payload('ready', { manifestUrl: 'https://evil.test/preview.m3u8' })] }]) {
    const p = harness(setup); p.run('syncIncomingPreview()'); await p.settle();
    assert.equal(p.run('incomingPreview.phase'), 'unavailable'); assert.equal(p.timers.size, 0);
  }
});

test('fullscreen includes custom local controls, remains on pause, and exits when the view is left', () => {
  const p = harness(); let entered = 0; let exited = 0;
  const player = p.document.getElementById('preview-player');
  player.requestFullscreen = () => { entered++; p.document.fullscreenElement = player; return Promise.resolve(); };
  p.document.exitFullscreen = () => { exited++; p.document.fullscreenElement = null; return Promise.resolve(); };
  p.run('fullscreenIncomingPreview()'); assert.equal(entered, 1);
  p.run('toggleIncomingPreview()'); assert.equal(exited, 0);
  p.run("state.ui.activeView = 'devices'; syncIncomingPreview()"); assert.equal(exited, 1);
  assert.equal(p.requests.length, 0);
});

test('local mute/volume changes never call encoder/program/provider APIs', async () => {
  const p = harness(); p.run('togglePreviewMute(); setPreviewVolume({ value: 75 });');
  assert.equal(p.video.muted, false); assert.equal(p.video.volume, 0.75);
  p.run('setPreviewVolume({ value: 0 })'); assert.equal(p.video.muted, true);
  assert.equal(p.requests.length, 0);
});

function bulkHarness() {
  const p = harness();
  const bodies = [];
  const outcomes = [];
  p.context.bodies = bodies;
  p.context.outcomes = outcomes;
  p.run(`state.setup.stream = null;
    state.providerTargets = [
      { id: 'yt', provider: 'youtube', name: 'Example channel', selected: true },
      { id: 'fb', provider: 'facebook', name: 'Example page', selected: true },
      { id: 'blocked', provider: 'youtube', name: 'Blocked channel', selected: true }];
    state.setup.destinations = [{ id: 'yt', broadcast: { privacyStatus: 'unlisted', latencyPreference: 'low' } }];
    openPortalFormModal = (title, kicker, body) => {
      bodies.push(body); state.ui.modal.open = true; state.ui.modal.card = { classList: { add() {} }, setAttribute() {} };
    };
    loadWorkspaceData = async () => true;
    apiCall = async (method, path, body) => { outcomes.push({ method, path, body });
      if (path.includes('/fb/')) throw new Error('Facebook needs attention.'); return { success: true }; };`);
  const form = { id: 'modal-bulk-titles-form', elements: { title: { value: 'Draft title' }, description: { value: 'Draft details' } },
    querySelectorAll: () => [{ value: 'yt' }, { value: 'fb' }] };
  p.context.form = form;
  p.run('modalContent = () => ({ querySelector: () => form });');
  return { ...p, bodies, outcomes, form };
}

test('bulk rows separate identity/provider/eligibility and blocked YouTube has an actionable chooser', () => {
  const p = bulkHarness(); p.run('openBulkTitlesModal()');
  const body = p.bodies[0];
  assert.match(body, /Description \(optional\)/); assert.match(body, /required value=/);
  assert.match(body, /bulk-detail-identity/); assert.match(body, /Choose an event first/);
  assert.match(body, /data-action="bulk-choose-event" data-target-id="blocked"/);
  assert.match(body, /Your edits will be kept/);
  assert.doesNotMatch(body, /thumbnail|AI|localStorage/);
});

test('bulk submit disabled with visible count/reason for zero selection, no eligibility, busy and locked', () => {
  const p = bulkHarness();
  p.run('bulkDetailsDraft().targetIds = []');
  assert.equal(p.run('bulkDetailSubmitState().disabled'), true);
  assert.match(p.run('bulkDetailSubmitState().reason'), /Select at least one/);
  p.run("state.providerTargets = [state.providerTargets[2]]");
  assert.match(p.run('bulkDetailSubmitState().reason'), /No eligible channels/);
  p.run("state.ui.busy['bulk-titles'] = true"); assert.equal(p.run('bulkDetailSubmitState().label'), 'Updating…');
  p.run("state.ui.busy = {}; state.setup.stream = { id: 's1' }");
  assert.match(p.run('bulkDetailSubmitState().reason'), /active session/);
});

test('bulk partial outcomes retain draft and retry only failed targets, preserving selected-event fields', async () => {
  const p = bulkHarness(); await p.run('submitModalBulkTitles(form)');
  assert.equal(p.run("state.bulkDetails.results.yt.state"), 'success');
  assert.equal(p.run("state.bulkDetails.results.fb.state"), 'failed');
  assert.equal(p.run('state.bulkDetails.title'), 'Draft title');
  assert.deepEqual(JSON.parse(JSON.stringify(p.outcomes[0].body)), {
    title: 'Draft title', description: 'Draft details', privacyStatus: 'unlisted', latencyPreference: 'low'
  });
  await p.run('submitModalBulkTitles(form)');
  assert.equal(p.outcomes.filter(row => row.path.includes('/yt/')).length, 1);
  assert.equal(p.outcomes.filter(row => row.path.includes('/fb/')).length, 2);
  assert.match(p.run('bulkDetailSummary()'), /Updated 1 of 2/);
});

test('YouTube missing-event mutation fails rather than silently skipping or implicitly creating', async () => {
  const p = bulkHarness();
  await assert.rejects(p.run("submitBulkTitleFor(state.providerTargets[2], 'blocked', 'Title', '')"), /Choose an event first/);
  assert.equal(p.outcomes.length, 0);
});

test('chooser retains bulk edits and returns only after confirmed event selection in current workspace', async () => {
  const p = bulkHarness();
  p.run('openChannelModal = async () => {}; state.ui.modal.open = true;');
  await p.run("chooseBulkDetailEvent({ dataset: { targetId: 'blocked' } })");
  assert.equal(p.run('state.bulkDetails.title'), 'Draft title');
  assert.equal(p.run("returnToBulkDetailsAfterSelection('blocked')"), false);
  p.run("state.setup.destinations.push({ id: 'blocked', broadcast: { id: 'event' } })");
  assert.equal(p.run("returnToBulkDetailsAfterSelection('blocked')"), true);
  assert.equal(p.run("state.bulkDetails.targetIds.includes('blocked')"), true);
  p.run("state.activeWorkspaceId = 'other'; resetBulkDetailsForWorkspace()");
  assert.equal(p.run('state.bulkDetails'), null);
});

test('bulk duplicate submit is blocked and uncertainty recovery is never treated as a successful selection', async () => {
  const p = bulkHarness();
  p.run("state.ui.busy['bulk-titles'] = true");
  await p.run('submitModalBulkTitles(form)'); assert.equal(p.outcomes.length, 0);
  for (const status of ['unknown', 'refresh_failed']) {
    assert.equal(p.run(`youtubeOutcomeNeedsRefresh({ status: '${status}' })`), true);
  }
  assert.equal(p.run("youtubeOutcomeNeedsRefresh({ status: 'success' })"), false);
});

test('whitespace-only bulk title has accessible validation and does not mutate any channel', async () => {
  const p = bulkHarness(); let message = ''; let reported = false;
  p.form.elements.title.value = '   ';
  p.form.elements.title.setCustomValidity = value => { message = value; };
  p.form.elements.title.reportValidity = () => { reported = true; };
  await p.run('submitModalBulkTitles(form)');
  assert.equal(message, 'Enter a stream title.'); assert.equal(reported, true);
  assert.equal(p.outcomes.length, 0);
});

test('late YouTube chooser loading cannot overwrite the returned bulk draft', () => {
  const p = bulkHarness();
  p.run(`bulkDetailsDraft(); state.bulkDetails.chooserTargetId = ''; document.getElementById('portal-modal-content').innerHTML = 'Retained bulk draft';
    finishYoutubeChannelModalLoad(state.providerTargets[0], 'select', { ok: true }, true)`);
  assert.equal(p.nodes.get('portal-modal-content').innerHTML, 'Retained bulk draft');
});

test('approved surfaces keep compact scrollable forms, wrapped identity and distinct focus', () => {
  assert.match(css, /\.bulk-details-dialog \{[^}]*width: min\(544px, 100%\)/);
  assert.match(css, /\.bulk-details-body \{[^}]*overflow-y: auto/);
  assert.match(css, /\.bulk-detail-identity \{[^}]*overflow-wrap: anywhere/);
  assert.match(css, /\.bulk-details-dialog textarea\.form-control \{ min-height: 88px/);
  assert.match(css, /\.bulk-details-dialog \.btn \{ min-height: 44px/);
  assert.doesNotMatch(html, /user-scalable=no|maximum-scale=1/);
});
