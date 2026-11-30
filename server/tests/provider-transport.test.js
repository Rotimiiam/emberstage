import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { getGlobalDispatcher } from 'undici';
import { createProviderTransport } from '../src/provider-transport.js';

const nativeFetch = globalThis.fetch;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, handler, deadlineMs = 150) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/response`;
  const transport = createProviderTransport({ deadlineMs, endpoints: [[url, 'GET', []]] });
  t.after(async () => { server.closeAllConnections(); await transport.close(); await new Promise(resolve => server.close(resolve)); });
  return { url, transport };
}
const objectBytes = size => Buffer.from('{"x":"' + 'x'.repeat(size - 8) + '"}');

test('real decoded JSON exact limit and compressed expansion are bounded', async t => {
  let size = 65536, compressed = false;
  const { url, transport } = await fixture(t, (_req, res) => {
    res.setHeader('content-type', 'application/json');
    if (compressed) res.setHeader('content-encoding', 'gzip');
    res.end(compressed ? gzipSync(objectBytes(size)) : objectBytes(size));
  }, 2000);
  for (const zip of [false, true]) {
    compressed = zip; size = 65536;
    assert.equal(Buffer.byteLength(await (await transport.fetch(url)).text()), size);
    size = 65537;
    await assert.rejects(transport.fetch(url), /AUTH_PROVIDER_TRANSPORT_FAILED/);
  }
});

test('compressed wire bytes are independently capped below decoded JSON limit', async t => {
  const body = gzipSync(objectBytes(65536));
  // Gzip padding is valid and ignored by the decoder, but still consumes wire bytes.
  let size = 65536;
  const { url, transport } = await fixture(t, (_req, res) => {
    const padded = Buffer.concat([body, Buffer.alloc(size - body.length)]);
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.write(padded.subarray(0, 32000)); res.end(padded.subarray(32000));
  }, 2000);
  assert.equal((await (await transport.fetch(url)).text()).length, 65536);
  size = 65537;
  await assert.rejects(transport.fetch(url));
});

test('chunked decoded overflow fails without Content-Length', async t => {
  const { url, transport } = await fixture(t, (_req, res) => {
    const body = objectBytes(65537);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write(body.subarray(0, 32768)); res.end(body.subarray(32768));
  }, 2000);
  await assert.rejects(transport.fetch(url));
});

test('real slow headers, stalled bodies and incremental chunked bodies share one deadline', async t => {
  for (const kind of ['headers', 'stall', 'chunks']) await t.test(kind, async t => {
    const { url, transport } = await fixture(t, async (_req, res) => {
      if (kind === 'headers') await sleep(300);
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"x":"');
      if (kind === 'stall') return;
      for (let i = 0; i < 10 && !res.destroyed; i++) { await sleep(40); res.write('x'); }
      if (!res.destroyed) res.end('"}');
    });
    const before = Date.now();
    await assert.rejects(transport.fetch(url));
    assert.ok(Date.now() - before >= 110, 'deadline reached, not an early dispatcher failure');
    assert.ok(Date.now() - before < 800);
  });
});

test('sequential token/key/profile work does not reset operation deadline', async t => {
  const { url, transport } = await fixture(t, async (_req, res) => {
    res.setHeader('content-type', 'application/json');
    await sleep(95);
    if (!res.destroyed) res.end('{}');
  });
  let completed = 0;
  await assert.rejects(transport.runOperation(undefined, async () => {
    await transport.fetch(url); completed++; await transport.fetch(url);
  }));
  assert.equal(completed, 1);
});

test('concurrent operations have independent timers; caller abort listeners are cleaned', async t => {
  const { url, transport } = await fixture(t, async (_req, res) => {
    res.setHeader('content-type', 'application/json');
    await sleep(90); if (!res.destroyed) res.end('{}');
  }, 220);
  const caller = new AbortController();
  let adds = 0, removes = 0;
  const add = caller.signal.addEventListener.bind(caller.signal), remove = caller.signal.removeEventListener.bind(caller.signal);
  caller.signal.addEventListener = (...args) => { adds++; return add(...args); };
  caller.signal.removeEventListener = (...args) => { removes++; return remove(...args); };
  const first = transport.runOperation(caller.signal, () => transport.fetch(url));
  const rejected = assert.rejects(first);
  await sleep(20);
  const second = transport.runOperation(undefined, () => transport.fetch(url));
  caller.abort();
  await rejected;
  assert.equal((await second).status, 200);
  assert.equal(adds, removes);
  const alreadyAborted = new AbortController(); alreadyAborted.abort();
  await assert.rejects(transport.fetch(url, { signal: alreadyAborted.signal }));
});

test('an earlier deadline cannot abort a later overlapping operation', async t => {
  const { url, transport } = await fixture(t, async (_req, res) => {
    res.setHeader('content-type', 'application/json');
    await sleep(70); if (!res.destroyed) res.end('{}');
  }, 180);
  const first = transport.runOperation(undefined, async () => { await sleep(130); return transport.fetch(url); });
  const rejection = assert.rejects(first);
  await sleep(120);
  const second = transport.runOperation(undefined, () => transport.fetch(url));
  await rejection;
  assert.equal((await second).status, 200);
});

test('redirects, unexpected URL/method/query, non-JSON and large headers fail closed', async t => {
  let mode = 'redirect', hits = 0;
  const { url, transport } = await fixture(t, (_req, res) => {
    hits++;
    if (mode === 'redirect') { res.writeHead(302, { location: url }); return res.end(); }
    if (mode === 'headers') res.setHeader('x-large', 'x'.repeat(17000));
    res.setHeader('content-type', mode === 'html' ? 'text/html' : 'application/json');
    res.end(mode === 'bad' ? '{bad}' : '{}');
  }, 2000);
  await assert.rejects(transport.fetch(url)); assert.equal(hits, 1);
  for (const candidate of [url + '?secret=no', url + '#fragment', url.replace('/response', '/else')]) await assert.rejects(transport.fetch(candidate));
  await assert.rejects(transport.fetch(url, { method: 'POST' }));
  await assert.rejects(transport.fetch(url, { redirect: 'follow' }));
  assert.equal(hits, 1);
  for (mode of ['headers', 'html', 'bad']) await assert.rejects(transport.fetch(url));
});

test('global fetch/dispatcher and unrelated default request remain untouched', async t => {
  const dispatcher = getGlobalDispatcher();
  const { url, transport } = await fixture(t, (_req, res) => { res.setHeader('content-type', 'application/json'); res.end(objectBytes(65537)); }, 2000);
  await assert.rejects(transport.fetch(url));
  assert.equal(globalThis.fetch, nativeFetch);
  assert.equal(getGlobalDispatcher(), dispatcher);
  assert.equal((await (await nativeFetch(url)).text()).length, 65537);
});
