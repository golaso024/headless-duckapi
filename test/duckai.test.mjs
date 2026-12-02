// test/duckai.test.mjs â€” unit tests for bot/lib/duckai.js and serverless/tgcloud/lib/duckai.js
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as duckai from '../bot/lib/duckai.js';
import * as serverlessDuckai from '../serverless/tgcloud/lib/duckai.js';

let passed = 0;
function ok(name) {
  passed++;
  console.log('  âœ“', name);
}

const silentLogger = { log() {}, warn() {}, error() {} };

// --- bot & serverless copies must remain byte-identical -------------------
{
  const a = readFileSync(new URL('../bot/lib/duckai.js', import.meta.url));
  const b = readFileSync(new URL('../serverless/tgcloud/lib/duckai.js', import.meta.url));
  assert.ok(a.equals(b), 'bot/lib/duckai.js and serverless/tgcloud/lib/duckai.js must be identical');
  ok('sync: bot/lib/duckai.js === serverless/tgcloud/lib/duckai.js');
}

// --- buildBrowserMock: DOM, attributes, TextEncoder, subtle.digest --------
{
  const { params } = duckai.buildBrowserMock('TestUA/1.0');
  const { window: win, document: doc } = params;
  assert.equal(Object.prototype.toString.call(win), '[object Window]');
  assert.equal(doc.querySelectorAll('*').constructor.name, 'NodeList');

  const div = doc.createElement('div');
  div.innerHTML = '<p>a<div>b</div></p>';
  assert.equal(div.innerHTML, '<p>a</p><div>b</div><p></p>');

  div.innerHTML = '<span id="box" class="alpha beta" title="a>b">hello <b>world</b></span>';
  const span = div.querySelector('#box');
  assert.ok(span, 'querySelector("#box") finds element parsed via innerHTML');
  assert.equal(span.getAttribute('title'), 'a>b');
  assert.equal(div.querySelector('.beta'), span);
  assert.equal(span.textContent, 'hello world');

  const clone = span.cloneNode(true);
  clone.textContent = 'changed';
  assert.equal(span.textContent, 'hello world', 'deep cloneNode must not share _kids');

  const encoded = new win.TextEncoder().encode('ÐŸÑ€Ð¸Ð²ÐµÑ‚');
  assert.ok(encoded instanceof Uint8Array);
  assert.equal(new win.TextDecoder().decode(encoded), 'ÐŸÑ€Ð¸Ð²ÐµÑ‚');

  const digestBuf = await win.crypto.subtle.digest('SHA-256', encoded);
  const gotHex = Buffer.from(digestBuf).toString('hex');
  const wantHex = createHash('sha256').update(encoded).digest('hex');
  assert.equal(gotHex, wantHex, 'crypto.subtle.digest must return real SHA-256');

  ok('buildBrowserMock: attributes, textContent, cloneNode, TextEncoder/Decoder, SHA-256');
}

// --- solveChallenge: realistic browser checks & normalization -------------
{
  const challengeJs = `(() => {
    const g = !function(){return this}();
    const d = document.createElement('div');
    d.innerHTML = '<p id="target">ok</p>';
    const enc = new TextEncoder().encode('hi');
    return {
      client_hashes: ['abc', String(g === window), String(d.querySelector('#target')?.textContent), String(enc.length)],
      meta: { debug: '1' },
    };
  })()`;
  const b64 = Buffer.from(challengeJs, 'utf8').toString('base64');
  for (const [label, mod] of [['bot', duckai], ['serverless', serverlessDuckai]]) {
    const res = await mod.solveChallenge(b64, { ua: 'UA', origin: 'https://duck.ai', stack: 'Error\nat x' });
    assert.equal(res.fallback, false, label + ' challenge must not fall back');
    const decoded = JSON.parse(Buffer.from(res.token, 'base64').toString('utf8'));
    assert.equal(decoded.client_hashes.length, 4);
    assert.equal(decoded.client_hashes[1], createHash('sha256').update('true').digest('base64'));
    assert.equal(decoded.client_hashes[2], createHash('sha256').update('ok').digest('base64'));
    assert.equal(decoded.client_hashes[3], createHash('sha256').update('2').digest('base64'));
  }
  ok('solveChallenge: !function(){return this}(), innerHTML+#id, new TextEncoder()');
}

// --- createChunkDecoder: split multi-byte UTF-8 across chunks -------------
{
  const sample = 'ÐŸÑ€Ð¸Ð²ÐµÑ‚, ðŸ¦† Ð¼Ð¸Ñ€! â€” Ñ‚ÐµÑÑ‚';
  const raw = new TextEncoder().encode(sample);
  for (const pureJs of [false, true]) {
    const dec = duckai.createChunkDecoder({ pureJs });
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      out += dec.push(raw.subarray(i, i + 1)); // worst-case 1 byte per chunk
    }
    out += dec.flush();
    assert.equal(out, sample, '1-byte chunked UTF-8 decode (pureJs=' + pureJs + ')');
  }
  ok('createChunkDecoder: preserves split Cyrillic & emoji across chunk boundaries');
}

// --- getModels: parses models and throws on HTTP error --------------------
{
  const fakeFetch = async () => new Response(JSON.stringify({
    models: [
      { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', entityHasAccess: true, supportsImageUpload: true, supportedReasoningEffort: ['none', 'low'] },
      { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', provider: 'openai', entityHasAccess: false, supportsImageUpload: true, supportedReasoningEffort: ['none', 'low', 'medium'] },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const models = await duckai.getModels(fakeFetch);
  assert.equal(models.length, 2);
  assert.equal(models[0].free, true);
  assert.equal(models[1].free, false);
  await assert.rejects(() => duckai.getModels(async () => new Response('err', { status: 503 })), /models: HTTP 503/);
  ok('getModels: maps duck.ai model metadata and rejects non-2xx');
}

// --- parseRetryAfter ------------------------------------------------------
{
  assert.equal(duckai.parseRetryAfter('42'), 42);
  assert.equal(duckai.parseRetryAfter('1.2'), 2);
  const future = new Date(Date.now() + 15000).toUTCString();
  const ra = duckai.parseRetryAfter(future);
  assert.ok(ra >= 13 && ra <= 16, 'HTTP-date retry-after: ' + ra);
  assert.equal(duckai.parseRetryAfter(''), null);
  ok('parseRetryAfter: delta-seconds and HTTP-date');
}

// --- chat SSE: chunked UTF-8, trailing line without \n, generate-image ----
{
  duckai.resetToken();
  duckai.resetFeVersion();
  const challengeB64 = Buffer.from('({ client_hashes: ["x"], meta: {} })', 'utf8').toString('base64');
  const sseBytes = new TextEncoder().encode([
    'data: {"message":"ÐŸÑ€Ð¸Ð²ÐµÑ‚ "}\n\n',
    'data: {"message":"ðŸ¦†"}\n\n',
    'data: {"name":"generate-image","data":{"type":"image-title","title":"Duck"}}\n\n',
    'data: {"name":"generate-image","data":{"type":"image-partial","b64Image":"UFJF","width":4,"height":4,"format":"jpeg"}}\n\n',
    'data: {"name":"generate-image","data":{"status":"success","b64Image":"RklO","width":8,"height":8,"format":"png","imageModelDisplayName":"GPT Image","generationDurationMs":120}}\n\n',
    'data: {"message":"!"}', // intentionally no trailing newline
  ].join(''));
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u === 'https://duck.ai/') {
      return new Response('<html data-version-tag="2026.12" data-version-sha="deadbeef"><script src="/dist/duckai-dist/entry.duckai.abc123.js"></script></html>', { status: 200 });
    }
    if (u.endsWith('/duckchat/v1/status')) {
      return new Response('', { status: 200, headers: { 'x-vqd-hash-1': challengeB64 } });
    }
    if (u.endsWith('/duckchat/v1/chat')) {
      const stream = new ReadableStream({
        start(ctrl) {
          // slice right in the middle of the 4-byte duck emoji
          for (let i = 0; i < sseBytes.length; i += 3) {
            ctrl.enqueue(sseBytes.subarray(i, i + 3));
          }
          ctrl.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    throw new Error('unexpected url: ' + u);
  };

  const deltas = [];
  const imgEvents = [];
  const out = await duckai.chat({
    model: 'gpt-6-luna',
    messages: [{ role: 'user', content: 'draw' }],
    image: true,
    fetchFn: fakeFetch,
    logger: silentLogger,
    onDelta: (d) => deltas.push(d),
    onImageEvent: (ev) => imgEvents.push(ev),
  });
  assert.deepEqual(deltas, ['ÐŸÑ€Ð¸Ð²ÐµÑ‚ ', 'ðŸ¦†', '!']);
  assert.equal(out.text, 'ÐŸÑ€Ð¸Ð²ÐµÑ‚ ðŸ¦†!');
  assert.equal(out.image.b64, 'RklO');
  assert.equal(out.image.title, 'Duck');
  assert.deepEqual(imgEvents.map((e) => e.type), ['title', 'preview', 'done']);
  ok('chat SSE: split UTF-8 bytes + trailing line + generate-image events');
}

// --- chat SSE: error payload inside 200 stream throws ---------------------
{
  const challengeB64 = Buffer.from('({ client_hashes: ["x"], meta: {} })', 'utf8').toString('base64');
  const errFetch = async (url) => {
    const u = String(url);
    if (u === 'https://duck.ai/') return new Response('<html data-version-tag="1" data-version-sha="a"></html>', { status: 200 });
    if (u.endsWith('/duckchat/v1/status')) return new Response('', { status: 200, headers: { 'x-vqd-hash-1': challengeB64 } });
    return new Response('data: {"action":"error","status":400,"type":"ERR_BAD_REQUEST"}\n\n', { status: 200 });
  };
  await assert.rejects(
    () => duckai.chat({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }], fetchFn: errFetch, logger: silentLogger }),
    /ERR_BAD_REQUEST/
  );
  ok('chat SSE: JSON error inside 200 stream throws Error');
}

// --- single-flight + per-fetchFn cache + AbortSignal + 418 vs 429 ---------
{
  const challengeB64 = Buffer.from('({ client_hashes: ["x"], meta: {} })', 'utf8').toString('base64');
  let feHits = 0;
  let statusHits = 0;
  let chatHits = 0;
  const sfFetch = async (url) => {
    const u = String(url);
    if (u === 'https://duck.ai/') { feHits++; return new Response('<html data-version-tag="1" data-version-sha="a"></html>', { status: 200 }); }
    if (u.endsWith('/duckchat/v1/status')) { statusHits++; return new Response('', { status: 200, headers: { 'x-vqd-hash-1': challengeB64 } }); }
    chatHits++;
    return new Response('data: {"message":"ok"}\n\ndata: [DONE]\n\n', { status: 200 });
  };
  const [a, b] = await Promise.all([
    duckai.chat({ model: 'gpt-6-luna', messages: [{ role: 'user', content: '1' }], fetchFn: sfFetch, logger: silentLogger }),
    duckai.chat({ model: 'gpt-6-luna', messages: [{ role: 'user', content: '2' }], fetchFn: sfFetch, logger: silentLogger }),
  ]);
  assert.equal(a, 'ok');
  assert.equal(b, 'ok');
  assert.equal(feHits, 1, 'getFeMeta must single-flight concurrent cold calls');
  assert.equal(statusHits, 1, 'getToken must single-flight concurrent cold calls');
  assert.equal(chatHits, 2);

  // AbortError must not retry and must not clear valid cached token
  const ac = new AbortController();
  const abortFetch = async (url, init) => {
    const u = String(url);
    if (u === 'https://duck.ai/' || u.endsWith('/duckchat/v1/status')) return sfFetch(url);
    chatHits++;
    ac.abort();
    const e = new Error('aborted');
    e.name = 'AbortError';
    throw e;
  };
  // Seed cache for abortFetch, then abort on chat
  await duckai.getToken(abortFetch, { logger: silentLogger });
  let statusBefore = statusHits;
  await assert.rejects(
    () => duckai.chat({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'x' }], fetchFn: abortFetch, signal: ac.signal, logger: silentLogger }),
    (e) => e.name === 'AbortError'
  );
  assert.equal(statusHits, statusBefore, 'AbortError must not reset/re-solve token');

  // 429 fail-fast vs 418 retry
  let hits429 = 0;
  const fetch429 = async (url) => {
    const u = String(url);
    if (u === 'https://duck.ai/') return new Response('<html data-version-tag="1" data-version-sha="a"></html>', { status: 200 });
    if (u.endsWith('/duckchat/v1/status')) return new Response('', { status: 200, headers: { 'x-vqd-hash-1': challengeB64 } });
    hits429++;
    return new Response('rate limited', { status: 429, headers: { 'retry-after': '17' } });
  };
  const err429 = await duckai.chat({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }], fetchFn: fetch429, logger: silentLogger }).catch((e) => e);
  assert.equal(hits429, 1, '429 must fail fast without 4 retries');
  assert.equal(err429.status, 429);
  assert.equal(err429.retryAfter, 17);

  let hits418 = 0;
  const fetch418ThenOk = async (url) => {
    const u = String(url);
    if (u === 'https://duck.ai/') return new Response('<html data-version-tag="1" data-version-sha="a"></html>', { status: 200 });
    if (u.endsWith('/duckchat/v1/status')) return new Response('', { status: 200, headers: { 'x-vqd-hash-1': challengeB64 } });
    hits418++;
    if (hits418 === 1) return new Response('antibot', { status: 418 });
    return new Response('data: {"message":"recovered"}\n\ndata: [DONE]\n\n', { status: 200 });
  };
  const rec = await duckai.chat({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }], fetchFn: fetch418ThenOk, logger: silentLogger });
  assert.equal(rec, 'recovered');
  assert.equal(hits418, 2, '418 must refresh token and retry');

  ok('single-flight, AbortError no-retry, 429 fail-fast + retryAfter, 418 refresh');
}

console.log('duckai.test.mjs: %d checks passed', passed);

