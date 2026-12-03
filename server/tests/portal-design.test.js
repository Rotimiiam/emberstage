import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const html = fs.readFileSync(new URL('../public/app.html', import.meta.url), 'utf8');
const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');

test('portal design: preview stays empty and encoder setup belongs only to Devices', () => {
  const player = html.match(/<video\b[^>]*id="live-preview"[^>]*>[\s\S]*?<\/video>/)?.[0];
  assert.ok(player);
  assert.doesNotMatch(player, /\b(?:src|poster|autoplay|controls)\b|<source\b/);
  const livestream = html.slice(html.indexOf('<section id="overview-view"'), html.indexOf('<section id="broadcasts-view"'));
  const devices = html.slice(html.indexOf('<section id="devices-view"'), html.indexOf('<section id="workspace-view"'));
  assert.doesNotMatch(livestream, /encoder-panel|Encoder setup|player-empty/);
  assert.match(devices, /id="encoder-panel"/);
  assert.doesNotMatch(html, /id="last-sync-label"/);
  const frame = html.match(/<div class="player-frame">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(frame);
  assert.doesNotMatch(frame, /player-meta|active-session-chip|command-stage-title/);
});

test('light export: header, content title and mobile controls keep the exported hierarchy', () => {
  const header = html.match(/<header class="studio-topbar">([\s\S]*?)<\/header>/)?.[1];
  assert.ok(header);
  assert.match(header, /id="header-workspace-name"/);
  assert.match(header, /id="logout-btn"/);
  assert.doesNotMatch(header, /id="view-title"/);
  assert.ok(html.indexOf('<div class="studio-page-head">') > html.indexOf('<header class="studio-topbar">'));
  const mobile = html.match(/<nav class="mobile-nav"[\s\S]*?<\/nav>/)?.[0];
  assert.ok(mobile);
  assert.equal([...mobile.matchAll(/<button\b/g)].length, 4);
  assert.equal([...mobile.matchAll(/<svg\b/g)].length, 4);
  assert.match(css, /\.portal-app \.mobile-nav\s*\{\s*display:\s*grid;/);
});

test('Stitch themes: both palettes and the shader remain available', () => {
  assert.match(css, /--color-scheme:\s*light/);
  assert.match(css, /--color-scheme:\s*dark/);
  assert.match(css, /color-scheme:\s*var\(--color-scheme\)/);
  assert.doesNotMatch(css, /#portal-backdrop-canvas\s*\{\s*opacity:\s*0/);
  assert.doesNotMatch(css, /#12161c 0%, #0c0f14 64%/);
  assert.match(js, /ANIMATION_258_SOURCE_SHA256 = '[a-f0-9]{64}'/);
});

test('theme parity: dark changes colors but shares light layout geometry and breakpoints', () => {
  const darkTheme = css.match(/:root:where\(\[data-theme="dark"\]\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(darkTheme);
  for (const token of ['page-gutter', 'card-radius', 'control-radius', 'sidebar-padding', 'nav-padding']) {
    assert.doesNotMatch(darkTheme, new RegExp(`--${token}\\s*:`), `${token} must be shared across themes`);
  }
  const tablet = css.match(/@media\s*\(max-width:\s*900px\)\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(tablet);
  assert.match(tablet, /\.subscription-hero\s*\{/);
  assert.match(tablet, /\.subscription-price-panel\s*\{/);
  assert.doesNotMatch(tablet, /data-theme/);
});

function themeHarness({ saved = null, dark = false, storageBlocked = false } = {}) {
  const attributes = () => ({
    attrs: {}, callbacks: {}, listeners: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(name, callback) {
      (this.listeners[name] ||= []).push(callback);
      this.callbacks[name] = (...args) => this.listeners[name].forEach((listener) => listener(...args));
    }
  });
  const buttons = [attributes(), attributes()];
  const root = { dataset: {} };
  const storage = new Map(saved === null ? [] : [['emberstage.portal.theme', saved]]);
  const media = { matches: dark, addEventListener(_name, callback) { this.change = callback; } };
  const shaderDraws = [];
  const window = {
    matchMedia: () => media,
    localStorage: {
      getItem(key) { if (storageBlocked) throw new Error('Storage blocked'); return storage.get(key) ?? null; },
      setItem(key, value) { if (storageBlocked) throw new Error('Storage blocked'); storage.set(key, value); }
    },
    __emberstageBackdrop: { draw(time) { shaderDraws.push({ theme: root.dataset.theme, time }); } }
  };
  const document = { documentElement: root, querySelectorAll: () => buttons };
  const context = vm.createContext({ window, document, state: {} });
  const controller = js.match(/^function initPortalTheme\([^]*?^\}/m)?.[0];
  assert.ok(controller, 'the portal must initialize its manual theme control');
  vm.runInContext(controller, context);
  context.initPortalTheme();
  return { root, buttons, storage, media, shaderDraws, init: () => context.initPortalTheme() };
}

test('theme switch: signing in and repeating initialization never binds duplicate toggle handlers', () => {
  const h = themeHarness({ saved: 'light' });
  h.init();
  h.init();
  for (const button of h.buttons) assert.equal(button.listeners.click.length, 1);
  h.buttons[0].callbacks.click();
  assert.equal(h.root.dataset.theme, 'dark');
  assert.equal(h.storage.get('emberstage.portal.theme'), 'dark');
  assert.equal(h.buttons[1].attrs['aria-label'], 'Switch to light mode');
  h.init();
  h.buttons[1].callbacks.click();
  assert.equal(h.root.dataset.theme, 'light');
  assert.equal(h.shaderDraws.at(-1).theme, 'light');
});

test('theme switch: repeated initialization preserves a manual choice when storage is blocked', () => {
  const h = themeHarness({ storageBlocked: true });
  h.buttons[0].callbacks.click();
  assert.equal(h.root.dataset.theme, 'dark');
  h.init();
  h.media.matches = false;
  h.media.change();
  assert.equal(h.root.dataset.theme, 'dark');
  h.buttons[1].callbacks.click();
  assert.equal(h.root.dataset.theme, 'light');
});

test('theme switch: manual choice overrides the OS, updates both controls and shader, and survives reload', () => {
  const h = themeHarness({ saved: 'light', dark: true });
  assert.equal(h.root.dataset.theme, 'light');
  assert.equal(h.buttons[0].attrs['aria-label'], 'Switch to dark mode');
  h.buttons[0].callbacks.click();
  assert.equal(h.root.dataset.theme, 'dark');
  assert.equal(h.storage.get('emberstage.portal.theme'), 'dark');
  assert.equal(h.buttons[1].attrs['aria-label'], 'Switch to light mode');
  assert.equal(h.shaderDraws.at(-1).theme, 'dark');
  h.media.matches = false;
  h.media.change();
  assert.equal(h.root.dataset.theme, 'dark');
  assert.equal(themeHarness({ saved: h.storage.get('emberstage.portal.theme'), dark: false }).root.dataset.theme, 'dark');
  h.buttons[1].callbacks.click();
  assert.equal(h.root.dataset.theme, 'light');
  assert.equal(h.shaderDraws.at(-1).theme, 'light');
});

test('theme switch: system changes apply only before a manual choice, even when storage is blocked', () => {
  const h = themeHarness({ storageBlocked: true });
  assert.equal(h.root.dataset.theme, 'light');
  h.media.matches = true;
  h.media.change();
  assert.equal(h.root.dataset.theme, 'dark');
  h.buttons[0].callbacks.click();
  assert.equal(h.root.dataset.theme, 'light');
  h.media.change();
  assert.equal(h.root.dataset.theme, 'light');
});

test('theme switch: saved light mode is applied before the stylesheet without trusting invalid preferences', () => {
  const early = html.match(/<script id="portal-theme-init">([^]*?)<\/script>/)?.[1];
  assert.ok(early);
  assert.ok(html.indexOf('id="portal-theme-init"') < html.indexOf('href="/app/app.css"'));
  for (const [saved, expected] of [['light', 'light'], ['dark', 'dark'], ['invalid', 'dark']]) {
    const document = { documentElement: { dataset: {} } };
    const window = { localStorage: { getItem: () => saved }, matchMedia: () => ({ matches: true }) };
    vm.runInNewContext(early, { window, document });
    assert.equal(document.documentElement.dataset.theme, expected);
  }
  assert.match(css, /:root:where\(\[data-theme="dark"\]\)/);
  assert.doesNotMatch(css, /prefers-color-scheme:\s*dark/);
  assert.equal([...html.matchAll(/\bdata-theme-toggle\b/g)].length, 2);
});

test('Stitch layout: headings do not style Channels content and active navigation styles stay scoped', () => {
  for (const block of css.matchAll(/([^{}]+)\{([^{}]*font-size[^{}]*)\}/g)) {
    assert.doesNotMatch(block[1], /channels-slot/);
  }
  assert.match(css, /\.portal-app \.nav-link\.nav-link-active\s*\{/);
  assert.match(css, /\.portal-app \.mobile-nav-link\.mobile-nav-link-active\s*\{/);
  assert.doesNotMatch(css, /max-width:\s*1180px/);
  assert.match(js, /class="connected-channels-section"/);
  assert.match(js, /class="connections-section"/);
  assert.doesNotMatch(js, /class="connections-details"/);
});

test('Stitch Devices: the actual device list precedes pairing and encoder details start closed', () => {
  const render = js.match(/^function renderDevicesPanel\([^]*?^\}/m)?.[0];
  assert.ok(render);
  assert.ok(render.indexOf('device-list-card') < render.indexOf('pairing-card'));
  assert.match(render, /id="pairing-code-form"/);
  assert.match(render, /<label class="pairing-name-field" for="pairing-device-name">[\s\S]*?Device name[\s\S]*?<input id="pairing-device-name"/);
  assert.match(render, /data-action="revoke-device"/);
  assert.match(css, /\.pairing-name-field/);
  const details = html.match(/<details\b[^>]*class="portal-details encoder-details"[^>]*>/)?.[0];
  assert.ok(details);
  assert.doesNotMatch(details, /\bopen\b/);
});

test('launch navigation hover/focus and controls use accessible theme-aware tokens', () => {
  assert.match(css, /--focus-ring:\s*#a63500/);
  assert.match(css, /--focus-ring:\s*#ff5500/);
  assert.match(css, /--nav-hover-bg:\s*transparent/);
  assert.match(css, /\.nav-link:hover:not\(\.nav-link-active\)[\s\S]*?background:\s*var\(--nav-hover-bg\)/);
  assert.match(css, /\.nav-link:focus-visible,[\s\S]*?outline:\s*2px solid var\(--focus-ring\)/);
  assert.match(css, /\.portal-app \.studio-upgrade \{ min-height: 36px; height: 36px;/);
  assert.match(css, /\.auth-card \.auth-social-facebook \{ background: #0866ff; color: #FFFFFF; \}/);
  assert.doesNotMatch(css, /\.auth-card \.auth-social-twitch\s*\{/);
});

test('compact 320px navigation retains its accessible name and member invite stays one-line', () => {
  assert.match(html, /class="mobile-nav-link"[^>]*data-view="overview"[^>]*aria-label="Livestreaming"[\s\S]*?mobile-nav-label-full">Livestreaming[\s\S]*?mobile-nav-label-compact" aria-hidden="true">Live/);
  assert.match(css, /@media \(max-width: 340px\)\s*\{[\s\S]*?\.mobile-nav-label-full \{ display: none; \}[\s\S]*?\.mobile-nav-label-compact \{ display: inline; \}[\s\S]*?section-head-tight > \[data-action="invite-member"\][\s\S]*?white-space: nowrap;/);
});

const lightFragment = js.match(/const fs = `([^]*?)`;/)?.[1];
const darkFragment = js.match(/const darkFs = `([^]*?)`;/)?.[1];
test('shader sources: exported light and retained approved dark fragments remain pinned', () => {
  const digest = source => createHash('sha256').update(source.replace(/[ \t]+$/gm, '')).digest('hex');
  assert.equal(digest(lightFragment), 'b421de5baa30b08373ba53dec90e19824ca4900d78b35ca4601d6de396d340d2');
  assert.equal(digest(darkFragment), 'efabac03626f1535e24d8e64402300d941f46a4311715c456c1ad78e5e037adb');
});

test('shader themes: a reduced-motion theme change redraws without allocating another canvas or animation loop', () => {
  const listeners = {};
  const theme = { matches: false, addEventListener(_type, callback) { listeners.theme = callback; } };
  const motion = { matches: true, addEventListener(_type, callback) { listeners.motion = callback; } };
  let current;
  let programs = 0;
  let buffers = 0;
  let frames = 0;
  const draws = [];
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2,
    createShader: type => ({ type }), shaderSource(shader, source) { shader.source = source; },
    compileShader() {}, getShaderParameter: () => true,
    createProgram() { programs++; return { shaders: [] }; },
    attachShader(program, shader) { program.shaders.push(shader); },
    linkProgram() {}, getProgramParameter: () => true,
    getAttribLocation: () => 0, getUniformLocation: () => null,
    createBuffer() { buffers++; return {}; }, bindBuffer() {}, bufferData() {},
    isContextLost: () => false, useProgram(program) { current = program; },
    enableVertexAttribArray() {}, vertexAttribPointer() {}, viewport() {},
    drawArrays() { draws.push(current.shaders.find(shader => shader.type === 2).source); }
  };
  const canvas = {
    width: 300, height: 150, dataset: {}, setAttribute() {}, addEventListener() {},
    getContext: () => gl, getBoundingClientRect: () => ({ width: 1280, height: 720 })
  };
  const root = { classList: { add() {}, remove() {} } };
  const window = {
    devicePixelRatio: 2, addEventListener() {},
    matchMedia: query => query.includes('color-scheme') ? theme : motion,
    requestAnimationFrame() { frames++; return frames; }, cancelAnimationFrame() {}
  };
  const document = { documentElement: { dataset: {} }, hidden: false, querySelector: () => root, getElementById: () => canvas, addEventListener() {} };
  const context = vm.createContext({ window, document, Float32Array, vs: 'vertex', fs: lightFragment, darkFs: darkFragment,
    BACKDROP_MAX_EDGE: 1280, ANIMATION_258_SOURCE_SHA256: 'light-source', ANIMATION_33_SOURCE_SHA256: 'dark-source' });
  vm.runInContext(js.match(/^function backdropReducedMotion\([^]*?^\}/m)[0] + '\n' + js.match(/^function mountPortalBackdrop\([^]*?^\}/m)[0], context);
  context.mountPortalBackdrop();
  assert.equal(canvas.width, 1280);
  assert.equal(canvas.height, 720);
  assert.equal(draws.at(-1), lightFragment);
  theme.matches = true;
  listeners.theme();
  assert.equal(draws.at(-1), darkFragment);
  assert.equal(window.__emberstageBackdrop.sourceSha256, 'dark-source');
  assert.equal(frames, 0);
  assert.equal(programs, 2);
  assert.equal(buffers, 1);
  document.documentElement.dataset.theme = 'light';
  window.__emberstageBackdrop.draw(0);
  assert.equal(draws.at(-1), lightFragment, 'manual light overrides the OS dark shader');
  document.documentElement.dataset.theme = 'dark';
  window.__emberstageBackdrop.draw(0);
  assert.equal(draws.at(-1), darkFragment);
  assert.equal(programs, 2);
  assert.equal(buffers, 1);
  document.documentElement.dataset.theme = 'light';
  theme.matches = false;
  listeners.theme();
  assert.equal(draws.at(-1), lightFragment);
  motion.matches = false;
  listeners.motion();
  assert.equal(frames, 1);
  window.__emberstageBackdrop.stop();
});

test('portal design: shared controls have unique IDs and unsupported navigation is absent', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.match(html, /src="\/assets\/brand\/emberstage-logo\.svg"/);
  assert.match(html, /id="portal-backdrop-canvas"/);
  assert.doesNotMatch(html, />Analytics<|>Notifications<|>Instagram<|>SRT<|>WHIP</);
});

function channelsFixture() {
  const flags = new Set(['is-rail']);
  const shell = { classList: { toggle(name, on) { on ? flags.add(name) : flags.delete(name); } } };
  const manage = { hidden: false };
  const live = { appendChild(panel) { panel.parentElement = live; } };
  const page = { appendChild(panel) { panel.parentElement = page; } };
  const field = { value: 'Unsaved title', focused: 0, focus() { this.focused++; } };
  const panel = {
    parentElement: live, hidden: false, querySelector(selector) {
      return selector === '.channels-panel-shell' ? shell : manage;
    }, contains(element) { return element === field; }
  };
  const document = {
    activeElement: null,
    getElementById(id) { return { 'channels-panel': panel, 'channels-live-slot': live, 'channels-page-slot': page }[id]; }
  };
  const declaration = js.match(/^function placeChannelsPanel\([^]*?^\}/m)?.[0];
  assert.ok(declaration);
  const context = vm.createContext({ document });
  vm.runInContext(declaration, context);
  return { flags, manage, live, page, field, panel, document, move: context.placeChannelsPanel };
}

test('portal design: channel panel switches detail mode without replacing drafts or stealing focus', () => {
  const f = channelsFixture();
  f.move('broadcasts');
  assert.equal(f.panel.parentElement, f.page);
  assert.ok(f.flags.has('is-page'));
  assert.ok(!f.flags.has('is-rail'));
  assert.equal(f.manage.hidden, true);
  assert.equal(f.field.value, 'Unsaved title');
  assert.equal(f.field.focused, 0);
  f.document.activeElement = f.field;
  f.move('overview');
  assert.equal(f.panel.parentElement, f.live);
  assert.ok(f.flags.has('is-rail'));
  assert.equal(f.manage.hidden, false);
  assert.equal(f.field.focused, 1);
});

test('portal design: channel mode also reconciles when already in the right slot', () => {
  const f = channelsFixture();
  f.panel.parentElement = f.page;
  f.move('broadcasts');
  assert.ok(f.flags.has('is-page'));
  assert.equal(f.manage.hidden, true);
});
