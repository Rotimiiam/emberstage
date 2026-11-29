import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = ':memory:';
const { handleRequest } = await import('../src/server.js');

test('portal serves fixed public brand and font assets with correct content types', async (t) => {
  const server = http.createServer(handleRequest);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const asset of ['favicon.svg', 'emberstage-logo.svg', 'emberstage-wordmark.svg']) {
    const res = await fetch(`${base}/assets/brand/${asset}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/svg+xml');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(await res.text(), /<svg\b/);
  }
  const css = await fetch(`${base}/assets/css/emberstage_brand.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.match(await css.text(), /--ember-brand-/);
  for (const asset of ['inter-latin.woff2', 'space-grotesk-latin.woff2', 'jetbrains-mono-latin.woff2']) {
    const res = await fetch(`${base}/assets/fonts/${asset}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'font/woff2');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Buffer.from(await res.arrayBuffer()).subarray(0, 4).toString(), 'wOF2');
  }
  const notices = await fetch(`${base}/assets/fonts/LICENSES.txt`);
  assert.equal(notices.status, 200);
  assert.match(notices.headers.get('content-type'), /^text\/plain/);
  const license = await notices.text();
  for (const family of ['Inter', 'Space Grotesk', 'JetBrains Mono']) {
    assert.ok(license.includes(`Copyright 2020 The ${family} Project Authors`));
  }
  assert.match(license, /SIL OPEN FONT LICENSE Version 1\.1/);
  const portal = await fetch(`${base}/app`);
  assert.equal(portal.headers.get('content-security-policy'), "default-src 'self' 'unsafe-inline' 'unsafe-eval';");
  assert.doesNotMatch(await portal.text(), /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  const portalCss = await (await fetch(`${base}/app/app.css`)).text();
  for (const family of ['Inter', 'Space Grotesk', 'JetBrains Mono']) {
    assert.ok(portalCss.includes(`font-family: '${family}'`));
  }
  for (const forbidden of ['/assets/brand/missing.svg', '/assets/brand/../../server/.env', '/assets/css/../js/private.js', '/assets/fonts/missing.woff2', '/assets/fonts/../../../server/.env']) {
    assert.equal((await fetch(base + forbidden)).status, 404);
  }
});
