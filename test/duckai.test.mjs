// test/duckai.test.mjs — unit tests for bot/lib/duckai.js and serverless/tgcloud/lib/duckai.js
import assert from 'node:assert/strict';
import * as duckai from '../bot/lib/duckai.js';
import * as serverlessDuckai from '../serverless/tgcloud/lib/duckai.js';

let passed = 0;
function ok(name) {
  passed++;
  console.log('  ✓', name);
}

// --- buildBrowserMock: DOM & HTML5 fragment normalization -----------------
{
  const { params } = duckai.buildBrowserMock('TestUA/1.0');
  const { window: win, document: doc } = params;
  assert.equal(Object.prototype.toString.call(win), '[object Window]');
  assert.equal(doc.querySelectorAll('*').constructor.name, 'NodeList');

  const div = doc.createElement('div');
  div.innerHTML = '<p>a<div>b</div></p>';
  // HTML5 <p> scoping closes <p> before <div>; orphan </p> synthesizes empty <p></p>
  assert.equal(div.innerHTML, '<p>a</p><div>b</div><p></p>');
  ok('buildBrowserMock: Window tag, NodeList name, HTML5 fragment parsing');
}

// --- solveChallenge: hashes client_hashes and populates meta --------------
{
  const challengeJs = '(() => ({ client_hashes: ["abc", "def"], meta: { debug: "1" }, extra: 42 }))()';
  const b64 = Buffer.from(challengeJs, 'utf8').toString('base64');
  for (const [label, mod] of [['bot', duckai], ['serverless', serverlessDuckai]]) {
    const res = await mod.solveChallenge(b64, { ua: 'UA', origin: 'https://duck.ai', stack: 'Error\nat x' });
    assert.equal(res.fallback, false, label + ' challenge must not fall back');
    const decoded = JSON.parse(Buffer.from(res.token, 'base64').toString('utf8'));
    assert.equal(decoded.extra, 42);
    assert.equal(decoded.client_hashes.length, 2);
    assert.notEqual(decoded.client_hashes[0], 'abc');
    assert.equal(decoded.client_hashes[0].length, 44); // base64 SHA-256
    assert.equal(decoded.meta.origin, 'https://duck.ai');
    assert.ok(Number(decoded.meta.duration) >= 3);
  }
  ok('solveChallenge: both bot & serverless hash client_hashes without fallback');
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

// --- chat SSE: streams deltas and handles generate-image tool events ------
{
  duckai.resetToken();
  duckai.resetFeVersion();
  const challengeB64 = Buffer.from('({ client_hashes: ["x"], meta: {} })', 'utf8').toString('base64');
  const sseLines = [
    'data: {"message":"Hello"}\n\n',
    'data: {"message":" world"}\n\n',
    'data: {"name":"generate-image","data":{"type":"image-title","title":"Duck"}}\n\n',
    'data: {"name":"generate-image","data":{"type":"image-partial","b64Image":"UFJF","width":4,"height":4,"format":"jpeg"}}\n\n',
    'data: {"name":"generate-image","data":{"status":"success","b64Image":"RklO","width":8,"height":8,"format":"png","imageModelDisplayName":"GPT Image","generationDurationMs":120}}\n\n',
    'data: [DONE]\n\n',
  ];
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u === 'https://duck.ai/') {
      return new Response('<html data-version-tag="2026.12" data-version-sha="deadbeef"><script src="/dist/duckai-dist/entry.duckai.abc123.js"></script></html>', { status: 200 });
    }
    if (u.endsWith('/duckchat/v1/status')) {
      return new Response('', { status: 200, headers: { 'x-vqd-hash-1': challengeB64 } });
    }
    if (u.endsWith('/duckchat/v1/chat')) {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(ctrl) {
          for (const line of sseLines) ctrl.enqueue(enc.encode(line));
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
    onDelta: (d) => deltas.push(d),
    onImageEvent: (ev) => imgEvents.push(ev),
  });
  assert.deepEqual(deltas, ['Hello', ' world']);
  assert.equal(out.text, 'Hello world');
  assert.equal(out.image.b64, 'RklO');
  assert.equal(out.image.title, 'Duck');
  assert.deepEqual(imgEvents.map((e) => e.type), ['title', 'preview', 'done']);
  ok('chat SSE: streams text deltas and generate-image lifecycle events');
}

console.log('duckai.test.mjs: %d checks passed', passed);
