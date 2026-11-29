import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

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

test('light export: shader is not hidden by the retired auth backdrop rules', () => {
  assert.match(css, /color-scheme:\s*light/);
  assert.doesNotMatch(css, /#portal-backdrop-canvas\s*\{\s*opacity:\s*0/);
  assert.doesNotMatch(css, /#12161c 0%, #0c0f14 64%/);
  assert.match(js, /ANIMATION_258_SOURCE_SHA256 = '[a-f0-9]{64}'/);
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
