// test/api.test.mjs — OpenAI-compatible API layer (api.js), no network needed:
// chat() and getModels() are injected as fakes, so duck.ai is never touched.
import path from 'node:path';
import assert from 'node:assert/strict';

const { startApiServer, resolveModel, resolveEffort, makeModelCache } = await import('../server/api.js');

// --- fakes --------------------------------------------------------------

const MODELS = [
  // list head is a "restricted flagship" — advertised by duck.ai but rejected
  // on chat. The default/alias resolution must NOT pick it; the chat layer
  // must fall back to the next family candidate when it errors.
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', provider: 'openai', free: true, image: false, efforts: ['none', 'low', 'medium'] },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', provider: 'openai', free: true, image: true, efforts: ['none', 'low', 'medium'] },
  { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', provider: 'anthropic', free: true, image: false, efforts: ['none', 'low'] },
  // advertises only "low": the API must not send the old hard-coded "none"
  { id: 'tinfoil/gpt-oss-120b', name: 'gpt-oss 120B', provider: 'tinfoil', free: true, image: false, efforts: ['low'] },
];

const chatCalls = [];
async function fakeChat(p) {
  chatCalls.push(JSON.parse(JSON.stringify({ ...p, onDelta: undefined, fetchFn: undefined, signal: undefined })));
  if (p.model === 'gpt-5.6-terra') {
    throw new Error('duck.ai chat HTTP 404: {"action":"error","status":404,"type":"ERR_MODEL_RESTRICTED"}');
  }
  if (p.image) {
    return { text: 'Here you go', image: { b64: Buffer.from('IMGDATA').toString('base64'), width: 8, height: 8, format: 'jpeg' } };
  }
  if (p.onDelta) { p.onDelta('Hello', 'Hello'); p.onDelta(' world', 'Hello world'); }
  return 'Hello world';
}

// --- resolveModel unit checks -------------------------------------------

assert.equal(resolveModel('claude-haiku-4-5', MODELS).id, 'claude-haiku-4-5');
assert.equal(resolveModel('CLAUDE-HAIKU-4-5', MODELS).id, 'claude-haiku-4-5'); // case-insensitive exact
assert.equal(resolveModel('', MODELS).id, 'gpt-5.4-mini'); // default = preferred, NOT the list head (terra)
// stale OpenAI ids from old clients must resolve to a current family member
assert.equal(resolveModel('gpt-4o-mini', MODELS).id, 'gpt-5.4-mini');
assert.equal(resolveModel('claude-3-haiku', MODELS).id, 'claude-haiku-4-5');
assert.equal(resolveModel('totally-unknown-model', MODELS), null);
console.log('  ✓ resolveModel: exact / case-insensitive / preferred default / stale-id aliases / unknown');

// --- server instances ----------------------------------------------------

const key = 'test-key-123';
const authServer = await startApiServer({ port: 0, apiKey: key, chat: fakeChat, listModels: async () => MODELS });
const openServer = await startApiServer({ port: 0, chat: fakeChat, listModels: async () => MODELS });
const badServer = await startApiServer({
  port: 0,
  chat: async () => { throw new Error('duck.ai chat HTTP 400: {"action":"error","status":400,"type":"ERR_BAD_REQUEST"}'); },
  listModels: async () => MODELS,
});
const AUTH = 'http://127.0.0.1:' + authServer.address().port;
const OPEN = 'http://127.0.0.1:' + openServer.address().port;
const BAD = 'http://127.0.0.1:' + badServer.address().port;

// --- /health -------------------------------------------------------------

{
  const r = await fetch(OPEN + '/health');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.mode, 'api');
  assert.deepEqual(j.endpoints, ['/v1/models', '/v1/chat/completions', '/v1/audio/speech', '/v1/audio/voices']);
  console.log('  ✓ /health: ok, mode=api, endpoints listed');
}

// --- auth ----------------------------------------------------------------

{
  let r = await fetch(AUTH + '/v1/models');
  assert.equal(r.status, 401);
  r = await fetch(AUTH + '/v1/models', { headers: { authorization: 'Bearer wrong-key' } });
  assert.equal(r.status, 401);
  const j = await r.json();
  assert.equal(j.error.type, 'authentication_error');
  r = await fetch(AUTH + '/v1/models', { headers: { authorization: 'Bearer ' + key } });
  assert.equal(r.status, 200);
  console.log('  ✓ API_KEY: missing / wrong key → 401, correct key → 200');
}

// --- /v1/models shape -----------------------------------------------------

{
  const r = await fetch(OPEN + '/v1/models');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.object, 'list');
  assert.deepEqual(j.data.map((m) => m.id), ['gpt-5.6-terra', 'gpt-5.4-mini', 'claude-haiku-4-5', 'tinfoil/gpt-oss-120b']);
  assert.equal(j.data[0].object, 'model');
  assert.equal(j.data[0].owned_by, 'openai');
  assert.deepEqual(j.data[0].reasoning_efforts, ['none', 'low', 'medium']);
  console.log('  ✓ /v1/models: OpenAI list shape + effort/image metadata');
}

// --- non-stream chat completion -------------------------------------------

{
  chatCalls.length = 0;
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-5.4-mini',
      messages: [
        { role: 'system', content: 'You are a duck.' },
        { role: 'user', content: 'Hi' },
      ],
    }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.id.startsWith('chatcmpl-'));
  assert.equal(j.object, 'chat.completion');
  assert.equal(j.model, 'gpt-5.4-mini');
  assert.equal(j.choices[0].message.role, 'assistant');
  assert.equal(j.choices[0].message.content, 'Hello world');
  assert.equal(j.choices[0].finish_reason, 'stop');
  assert.ok(j.usage.total_tokens > 0);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].effort, 'none'); // default
  // duck.ai rejects role:"system" with HTTP 400 ERR_BAD_REQUEST — the API must
  // fold it into the first user turn before calling the engine.
  assert.ok(chatCalls[0].messages.every((m) => m.role !== 'system'));
  assert.deepEqual(chatCalls[0].messages, [{ role: 'user', content: 'You are a duck.\n\nHi' }]);
  console.log('  ✓ non-stream chat.completion: content, usage, default effort, system folded');

  // developer is OpenAI's newer system role — same folding, same guarantee.
  chatCalls.length = 0;
  const rd = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-5.4-mini',
      messages: [{ role: 'developer', content: 'Be terse.' }, { role: 'user', content: 'Hi' }],
    }),
  });
  assert.equal(rd.status, 200);
  assert.deepEqual(chatCalls[0].messages, [{ role: 'user', content: 'Be terse.\n\nHi' }]);
  console.log('  ✓ developer role folded into the first user turn');
}

// --- default reasoning effort must match the model ---------------------------

{
  chatCalls.length = 0;
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'tinfoil/gpt-oss-120b', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 200);
  assert.equal(chatCalls[0].effort, 'low'); // "none" is rejected by duck.ai for this model
  console.log('  ✓ default effort: gpt-oss-120b (only "low" advertised) → "low", not "none"');
}

// --- streaming (SSE chunks + [DONE]) ---------------------------------------

{
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-haiku-4-5',
      messages: [{ role: 'user', content: 'Hi' }],
      stream: true,
      reasoning_effort: 'low',
    }),
  });
  assert.equal(r.status, 200);
  assert.ok((r.headers.get('content-type') || '').includes('text/event-stream'));
  const raw = await r.text();
  const lines = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
  assert.equal(lines[lines.length - 1], '[DONE]');
  const chunks = lines.slice(0, -1).map((l) => JSON.parse(l));
  assert.ok(chunks.every((c) => c.object === 'chat.completion.chunk'));
  assert.deepEqual(chunks[0].choices[0].delta, { role: 'assistant', content: '' });
  const text = chunks.slice(1, -1).map((c) => c.choices[0].delta.content).join('');
  assert.equal(text, 'Hello world');
  assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, 'stop');
  // the effort parameter reached the chat layer
  assert.equal(chatCalls[chatCalls.length - 1].effort, 'low');
  console.log('  ✓ stream: role chunk → content deltas → finish_reason stop → [DONE]');
}

// --- vision: OpenAI image_url part → duck.ai image part ---------------------

{
  chatCalls.length = 0;
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: png } }, { type: 'text', text: 'What is this?' }] }],
    }),
  });
  assert.equal(r.status, 200);
  const sent = chatCalls[0].messages[0].content;
  assert.equal(sent[0].type, 'image');
  assert.equal(sent[0].mimeType, 'image/png');
  assert.ok(sent[0].image.startsWith('data:image/png;base64,'));
  assert.deepEqual(sent[1], { type: 'text', text: 'What is this?' });
  console.log('  ✓ vision: image_url data:PNG → {type:"image", image, mimeType} + text part');
}

// --- image generation extension ----------------------------------------------

{
  chatCalls.length = 0;
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'draw a duck' }], image: true }),
  });
  const j = await r.json();
  assert.ok(Array.isArray(j.choices[0].message.images));
  assert.ok(j.choices[0].message.images[0].startsWith('data:image/jpeg;base64,'));
  assert.equal(chatCalls[0].image, true);
  console.log('  ✓ image:true extension → message.images data URL');
}

// --- validation errors ---------------------------------------------------------

{
  const post = (body) => fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  let r = await post('not json at all');
  assert.equal(r.status, 400);
  r = await post({});
  assert.equal(r.status, 400);
  r = await post({ messages: [] });
  assert.equal(r.status, 400);
  r = await post({ messages: [{ role: 'tool', content: 'x' }] });
  assert.equal(r.status, 400);
  r = await post({ messages: [{ role: 'system', content: '' }] });
  assert.equal(r.status, 400); // nothing left after folding
  r = await post({ messages: [{ role: 'user', content: 'hi' }], model: 'no-such-model' });
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error.code, 'model_not_found');
  chatCalls.length = 0;
  r = await post({ messages: [{ role: 'user', content: 'hi' }], model: 'claude-haiku-4-5', reasoning_effort: 'high' });
  assert.equal(r.status, 200); // loose mode clamps high -> low on ['none','low']
  assert.equal(chatCalls[chatCalls.length - 1].effort, 'low');
  r = await post({ messages: [{ role: 'user', content: 'hi' }], model: 'claude-haiku-4-5', reasoning_effort: 'banana' });
  assert.equal(r.status, 400);
  r = await fetch(OPEN + '/nope');
  assert.equal(r.status, 404);
  console.log('  ✓ validation: bad json / empty messages / role / model 404 / bad effort / 404 route');
}

// --- unknown model alias resolution (stale id reaches the right model) ---------

{
  chatCalls.length = 0;
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.model, 'gpt-5.4-mini'); // resolved upstream id in the response
  console.log('  ✓ stale model id "gpt-4o-mini" → resolved to gpt-5.4-mini');
}

// --- restricted-flagship fallback (duck.ai advertises models it then rejects) ---

{
  chatCalls.length = 0;
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.6-terra', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.model, 'gpt-5.4-mini'); // fell back inside the gpt family
  const tried = chatCalls.map((c) => c.model);
  assert.deepEqual(tried, ['gpt-5.6-terra', 'gpt-5.4-mini']);
  console.log('  ✓ ERR_MODEL_RESTRICTED → automatic fallback to the next family candidate');
}

// --- upstream 400 is a client error, not a gateway error ---------------------

{
  const r = await fetch(BAD + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 400); // NOT 502: clients must not retry a request that can never succeed
  const j = await r.json();
  assert.equal(j.error.type, 'invalid_request_error');
  console.log('  ✓ upstream 400 → 400 invalid_request_error (no retry storm)');
}

// --- streaming + image:true + stream_options.include_usage ------------------

{
  chatCalls.length = 0;
  const r = await fetch(OPEN + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-5.4-mini',
      messages: [{ role: 'user', content: 'draw a duck' }],
      stream: true,
      image: true,
      stream_options: { include_usage: true },
    }),
  });
  assert.equal(r.status, 200);
  const raw = await r.text();
  const lines = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
  assert.equal(lines[lines.length - 1], '[DONE]');
  const chunks = lines.slice(0, -1).map((l) => JSON.parse(l));
  const imgChunk = chunks.find((c) => c.choices?.[0]?.delta?.images);
  assert.ok(imgChunk, 'stream must emit images delta chunk');
  assert.ok(imgChunk.choices[0].delta.images[0].startsWith('data:image/jpeg;base64,'));
  const stopChunk = chunks.find((c) => c.choices?.[0]?.finish_reason === 'stop');
  assert.ok(stopChunk, 'stop chunk present');
  const usageChunk = chunks[chunks.length - 1];
  assert.deepEqual(usageChunk.choices, []);
  assert.ok(usageChunk.usage.prompt_tokens > 0);
  assert.ok(usageChunk.usage.completion_tokens > 0, 'completion_tokens must be computed from result.text');
  assert.equal(usageChunk.usage.total_tokens, usageChunk.usage.prompt_tokens + usageChunk.usage.completion_tokens);
  console.log('  ✓ stream + image:true + include_usage: emits images chunk and real usage totals');
}

// --- streaming client disconnect aborts upstream signal ---------------------

{
  let seenSignal = null;
  let abortedObserved = false;
  const slowServer = await startApiServer({
    port: 0,
    listModels: async () => MODELS,
    chat: async (p) => {
      seenSignal = p.signal;
      if (p.onDelta) p.onDelta('part1', 'part1');
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        if (p.signal) {
          p.signal.addEventListener('abort', () => {
            abortedObserved = true;
            clearTimeout(t);
            resolve();
          }, { once: true });
        }
      });
      return 'part1';
    },
  });
  const SLOW = 'http://127.0.0.1:' + slowServer.address().port;
  const ac = new AbortController();
  const res = await fetch(SLOW + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    signal: ac.signal,
  });
  const reader = res.body.getReader();
  await reader.read(); // first SSE chunk arrives after req body is fully read
  ac.abort();
  await reader.cancel().catch(() => {});
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(seenSignal, 'chat must receive an AbortSignal');
  assert.equal(seenSignal.aborted, true, 'client disconnect must abort upstream signal');
  assert.equal(abortedObserved, true, 'abort event listener must fire');
  slowServer.close();
  console.log('  ✓ stream disconnect: res.close aborts upstream AbortController');
}

// --- free:false filtering + live-aligned fallback + resolveEffort ---------

{
  const upstream = [
    { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', provider: 'openai', free: false, efforts: ['none', 'low'] },
    { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', free: true, efforts: ['none', 'low'] },
  ];
  const getM = makeModelCache({ listModels: async () => upstream });
  const got = await getM();
  assert.deepEqual(got.map((m) => m.id), ['gpt-6-luna']);

  const down = makeModelCache({ listModels: async () => { throw new Error('offline'); } });
  const fb = await down();
  assert.ok(fb.some((m) => m.id === 'claude-haiku-5-5'), 'fallback must use live claude-haiku-5-5');
  assert.equal(fb.some((m) => m.id === 'claude-haiku-4-5'), false);

  const luna = { id: 'gpt-6-luna', efforts: ['none', 'low'] };
  const oss = { id: 'tinfoil/gpt-oss-120b', efforts: ['low'] };
  const mistral = { id: 'mistral-small-2603', efforts: [] };
  assert.equal(resolveEffort('high', luna), 'low');
  assert.equal(resolveEffort('minimal', luna), 'none');
  assert.equal(resolveEffort('none', oss), 'low');
  assert.equal(resolveEffort('high', mistral), 'none');
  assert.equal(resolveEffort('high', luna, { strict: true }), null);
  assert.equal(resolveEffort('invalid', luna), null);
  console.log('  ✓ free:false filtered, live fallback ids, simplified model.efforts clamping');
}

// --- STRICT_MODELS=1 -------------------------------------------------------

{
  chatCalls.length = 0;
  const strictServer = await startApiServer({ port: 0, strictModels: true, chat: fakeChat, listModels: async () => MODELS });
  const S = 'http://127.0.0.1:' + strictServer.address().port;
  const postS = (b) => fetch(S + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b),
  });
  assert.equal((await postS({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] })).status, 404);
  assert.equal((await postS({ model: 'gpt-5.6-terra', messages: [{ role: 'user', content: 'hi' }] })).status, 502);
  assert.equal((await postS({ model: 'claude-haiku-4-5', reasoning_effort: 'high', messages: [{ role: 'user', content: 'hi' }] })).status, 400);
  strictServer.close();
  console.log('  ✓ STRICT_MODELS: no aliases (404), no restricted swap (502), strict effort (400)');
}

// --- lazy SSE headers: 429 before delta -> real HTTP 429; after -> SSE ----

{
  const rlServer = await startApiServer({
    port: 0,
    listModels: async () => MODELS,
    chat: async () => {
      const e = new Error('HTTP 429 (rate limit / lockout), retry after 33s, attempt 1');
      e.status = 429;
      e.retryAfter = 33;
      throw e;
    },
  });
  const RL = 'http://127.0.0.1:' + rlServer.address().port;
  for (const stream of [false, true]) {
    const r = await fetch(RL + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'hi' }], stream }),
    });
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '33');
    const j = await r.json();
    assert.equal(j.error.type, 'rate_limit_error');
    assert.equal(j.retry_after, 33);
  }
  rlServer.close();

  const lateServer = await startApiServer({
    port: 0,
    listModels: async () => MODELS,
    chat: async (p) => {
      if (p.onDelta) p.onDelta('partial', 'partial');
      throw new Error('HTTP 429 (rate limit / lockout), attempt 1');
    },
  });
  const rLate = await fetch('http://127.0.0.1:' + lateServer.address().port + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.4-mini', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  assert.equal(rLate.status, 200);
  const raw = await rLate.text();
  assert.ok(raw.includes('"rate_limit_error"'));
  assert.ok(raw.trim().endsWith('[DONE]'));
  lateServer.close();
  console.log('  ✓ lazy SSE headers: pre-delta 429 -> HTTP 429 + retry_after; mid-stream -> SSE error');
}

// --- x-api-key + fractional rate limiter + /v1/models/:id + bad URI --------

{
  const mServer = await startApiServer({
    port: 0,
    apiKeys: 'k1,k2',
    rateLimitRpm: 1,
    chat: fakeChat,
    listModels: async () => MODELS,
  });
  const M = 'http://127.0.0.1:' + mServer.address().port;
  assert.equal((await fetch(M + '/v1/models', { headers: { 'x-api-key': 'k1' } })).status, 200);
  const limited = await fetch(M + '/v1/models', { headers: { 'x-api-key': 'k1' } });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  assert.equal((await fetch(M + '/v1/models/gpt-5.4-mini', { headers: { authorization: 'Bearer k2' } })).status, 200);
  assert.equal((await fetch(OPEN + '/v1/models/nope')).status, 404);
  assert.equal((await fetch(OPEN + '/v1/%E0%A4%A')).status, 400);
  mServer.close();
  console.log('  ✓ x-api-key, per-key rate limiter, GET /v1/models/:id, malformed URI -> 400');
}

authServer.close();
openServer.close();
badServer.close();
console.log('api.test.mjs: all checks passed');
