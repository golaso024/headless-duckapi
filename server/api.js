#!/usr/bin/env node
// api.js — OpenAI-compatible HTTP API over the duck.ai protocol.
//
// A Telegram-free entrypoint: no BOT_TOKEN, no Bot API. The whole duck.ai
// client (core/duckai.js) is standalone, so this file is just a thin HTTP
// adapter on top of it. Challenge tokens / fe-metadata are cached in process
// memory by default, or persisted in SQLite (api-store.js -> DATA_DIR/duck-api.db)
// when DATA_DIR or PERSIST_TOKENS=1 is configured.
//
//   GET  /                        — status (also used by the Docker healthcheck)
//   GET  /health                  — same as /
//   GET  /v1/models               — live model list from duck.ai (static fallback)
//   GET  /v1/models/:id           — single model info
//   POST /v1/chat/completions     — chat completion, stream and non-stream
//
// OpenAI-compatible request/response. Extensions beyond the OpenAI schema:
//   "reasoning_effort": "none" | "low" | "medium"   (duck.ai reasoning effort)
//   "web_search": true                              (duck.ai WebSearch tool)
//   "image": true                                   (duck.ai GenerateImage tool;
//        response carries message.images = ["data:image/...;base64,..."])
// Vision works via standard OpenAI image_url parts (data: or http(s) URLs;
// JPEG is re-encoded to PNG in pure JS, duck.ai rejects JPEG parts).
//
// Env:  PORT (default 8080), API_KEY / API_KEYS (optional bearer / x-api-key),
//       RATE_LIMIT_RPM (default 30 for keyed clients; 0 disables),
//       PROXY_URL (http(s)/socks5 proxy for duck.ai traffic),
//       STRICT_MODELS ("1" disables model aliasing, family fallback, and
//         effort clamping — exact upstream ids & efforts only),
//       DATA_DIR / PERSIST_TOKENS=1 (persist challenge tokens in duck-api.db).
//
// CLI:  node server/api.js            — run the API server
//       node server/api.js models     — print the model list and exit

import './env.js';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as duckai from '../core/duckai.js';
import { makeProxiedFetch, redactProxyUrl } from '../core/proxyfetch.js';
import { sniffImageMime, jpegToPngDataUrl } from '../core/imgconv.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Static fallback aligned with live duck.ai models (for moments duck.ai is
// unreachable — /v1/models must stay predictable).
const FALLBACK_MODELS = [
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', provider: 'openai', free: true, image: true, efforts: ['none', 'low', 'medium'] },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', provider: 'openai', free: true, image: true, efforts: ['none', 'low'] },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', provider: 'anthropic', free: true, image: true, efforts: ['none', 'low'] },
  { id: 'mistral-small-2603', name: 'Mistral Small 4', provider: 'mistral', free: true, image: false, efforts: [] },
  { id: 'tinfoil/gpt-oss-120b', name: 'gpt-oss 120B', provider: 'tinfoil', free: true, image: false, efforts: ['low'] },
  { id: 'tinfoil/gemma4-31b', name: 'Gemma 4 31B', provider: 'tinfoil', free: true, image: true, efforts: ['none', 'low'] },
];
const MODELS_TTL_MS = 10 * 60 * 1000;
const RESTRICTED_TTL_MS = 5 * 60 * 1000;

// duck.ai's own model list leads with new flagships that are frequently
// RESTRICTED for anonymous users (ERR_MODEL_RESTRICTED on chat:
// gpt-5.6-terra, claude-sonnet-5-5) even though GET /duckchat/v1/models lists
// them. So the default model and family-alias resolution prefer this order —
// models that actually answer on the free tier. Anything not listed keeps the
// duck.ai order.
const PREFERRED_MODELS = [
  'gpt-5.4-mini', 'gpt-6-luna', 'claude-haiku-5-5', 'mistral-small-2603',
  'tinfoil/gemma4-31b', 'tinfoil/gpt-oss-120b',
  'gpt-5.6-terra', 'gpt-5.6-sol', 'claude-sonnet-5-5', 'claude-opus-5-5',
];
const prefRank = (id) => {
  const i = PREFERRED_MODELS.indexOf(String(id));
  return i === -1 ? 99 : i;
};

const usableModels = (models) => (models || []).filter((m) => m && m.free !== false);

const MAX_BODY = 32 * 1024 * 1024; // image data URLs can be large
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, status, message, type, code) {
  return sendJson(res, status, { error: { message, type: type || 'invalid_request_error', code: code || null } });
}

function estimateTokens(s) {
  return Math.ceil(String(s || '').length / 4);
}

function extractApiKey(req) {
  const m = String(req.headers['authorization'] || '').match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  return null;
}

function authOk(req, apiKeys) {
  if (!apiKeys.length) return true; // open server (no keys configured)
  const k = extractApiKey(req);
  return !!k && apiKeys.includes(k);
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function modelPayload(m, created) {
  return {
    id: m.id,
    object: 'model',
    created,
    owned_by: m.provider || 'duck.ai',
    // extra metadata (ignored by OpenAI clients):
    name: m.name || m.id,
    supports_image: !!m.image,
    reasoning_efforts: m.efforts || [],
  };
}

// ---------------------------------------------------------------------------
// models & reasoning effort
// ---------------------------------------------------------------------------

export function makeModelCache({ fetchFn, listModels } = {}) {
  const getM = listModels || ((...a) => duckai.getModels(...a));
  let cache = null;
  let ts = 0;
  let inflight = null;

  return async function getModels() {
    if (cache && Date.now() - ts < MODELS_TTL_MS) return cache;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const models = usableModels(await getM(fetchFn));
        if (models.length) { cache = models; ts = Date.now(); return models; }
        log('[api] no free models in upstream list, using static fallback');
      } catch (e) {
        log('[api] model list fetch failed, using static fallback:', (e && e.message) || e);
      }
      cache = cache || FALLBACK_MODELS;
      ts = Date.now();
      return cache;
    })().finally(() => { inflight = null; });
    return inflight;
  };
}

function modelFamily(idOrQuery) {
  const q = String(idOrQuery || '').toLowerCase();
  if (/gpt|openai|o[134]-/.test(q)) return 'gpt';
  if (/claude|anthropic/.test(q)) return 'claude';
  if (/mistral/.test(q)) return 'mistral';
  if (/gemma/.test(q)) return 'gemma';
  if (/oss/.test(q)) return 'oss';
  return null;
}

function isRestricted(restrictedUntil, id) {
  if (!restrictedUntil) return false;
  const until = restrictedUntil.get(id);
  if (!until) return false;
  if (Date.now() > until) { restrictedUntil.delete(id); return false; }
  return true;
}

// Resolve a client-supplied model id to a live duck.ai model. Exact id wins,
// then a substring match, then family aliases — so stale ids like
// "gpt-4o-mini" still resolve to a current GPT instead of erroring out.
// strict = true disables all aliasing (only exact case-insensitive match).
export function resolveModel(requested, models, strict = false, restrictedUntil = null) {
  const q = String(requested || '').trim().toLowerCase();
  if (!models || !models.length) return null;
  const byPref = (a, b) => {
    const ra = isRestricted(restrictedUntil, a.id) ? 1 : 0;
    const rb = isRestricted(restrictedUntil, b.id) ? 1 : 0;
    if (ra !== rb) return ra - rb;
    return prefRank(a.id) - prefRank(b.id);
  };
  if (!q) return models.slice().sort(byPref)[0];
  const exact = models.find((m) => m.id.toLowerCase() === q);
  if (exact) return exact;
  if (strict) return null;
  const sub = models.find((m) => m.id.toLowerCase().includes(q));
  if (sub) return sub;
  const family = modelFamily(q);
  if (family) {
    const candidates = models.filter((m) => m.id.toLowerCase().includes(family)).sort(byPref);
    if (candidates.length) return candidates[0];
  }
  return null;
}

// Models do not all accept the same reasoning efforts: e.g.
// tinfoil/gpt-oss-120b lists only "low", mistral-small-2603 lists [].
export function defaultEffort(model) {
  const efforts = (model && model.efforts) || [];
  return efforts.includes('none') ? 'none' : (efforts[0] || 'none');
}

// Clamp explicit client reasoning_effort directly onto model.efforts (in loose
// mode), without inventing a custom ranking scale. Strict mode returns null so
// unsupported values produce 400.
export function resolveEffort(requested, model, { strict = false } = {}) {
  const efforts = (model && model.efforts) || [];
  const fallback = defaultEffort(model);
  if (requested == null) return fallback;
  const q = String(requested).trim().toLowerCase();
  if (efforts.includes(q)) return q;
  if (strict) return null;
  if (!efforts.length) return fallback;
  if (q === 'none' || q === 'minimal' || q === 'low') return efforts[0];
  if (q === 'medium' || q === 'high' || q === 'xhigh' || q === 'max') return efforts[efforts.length - 1];
  return null;
}

// Chat with automatic model fallback: when duck.ai rejects the resolved model
// with ERR_MODEL_RESTRICTED / ERR_MODEL_UNAVAILABLE, retry the same family in
// preferred order (adjusting effort to the candidate's supported efforts).
export async function chatWithFallback(params, model, models, chat, onModelChange, opts = {}) {
  const restrictedUntil = opts.restrictedUntil || null;
  const requestedEffort = opts.requestedEffort;
  const family = modelFamily(model.id);
  const byPref = (a, b) => {
    const ra = isRestricted(restrictedUntil, a.id) ? 1 : 0;
    const rb = isRestricted(restrictedUntil, b.id) ? 1 : 0;
    if (ra !== rb) return ra - rb;
    return prefRank(a.id) - prefRank(b.id);
  };
  const candidates = family
    ? models.filter((m) => m.id !== model.id && m.id.toLowerCase().includes(family)).sort(byPref)
    : [];

  let currentModel = model;
  let currentEffort = params.effort;
  for (let i = 0; ; i++) {
    try {
      const result = await chat({ ...params, model: currentModel.id, effort: currentEffort });
      return { result, modelUsed: currentModel.id };
    } catch (e) {
      const msg = String((e && e.message) || e);
      const restricted = /ERR_MODEL_RESTRICTED|ERR_MODEL_UNAVAILABLE/.test(msg);
      if (restricted && restrictedUntil) {
        restrictedUntil.set(currentModel.id, Date.now() + RESTRICTED_TTL_MS);
      }
      if (restricted && i < candidates.length) {
        const next = candidates[i];
        log('[api] model ' + currentModel.id + ' rejected by duck.ai (' + (msg.match(/ERR_MODEL_\w+/) || ['restricted'])[0] +
          ') — retrying with ' + next.id);
        currentModel = next;
        currentEffort = resolveEffort(requestedEffort, next, { strict: false }) || defaultEffort(next);
        if (onModelChange) { try { onModelChange(next.id); } catch (e2) {} }
        continue;
      }
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------
// SSRF protection for external image_url fetching
// ---------------------------------------------------------------------------

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isPrivateIp(ip) {
  const bare = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = net.isIP(bare);
  if (ver === 4) return isPrivateIPv4(bare);
  if (ver === 6) {
    if (bare === '::' || bare === '::1') return true;
    if (bare.startsWith('::ffff:')) return isPrivateIPv4(bare.slice(7));
    if (/^f[cd][0-9a-f]{2}:/.test(bare)) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(bare)) return true; // link-local fe80::/10
    return false;
  }
  return false;
}

async function assertSafeImageUrl(rawUrl, { resolveDns = true } = {}) {
  const u = new URL(rawUrl);
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('image_url host is not allowed');
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('image_url points to a private/loopback address');
    return;
  }
  if (resolveDns) {
    const addrs = await dns.lookup(host, { all: true }).catch(() => []);
    for (const a of addrs) {
      if (isPrivateIp(a.address)) throw new Error('image_url resolved to a private/loopback address');
    }
  }
}

// ---------------------------------------------------------------------------
// vision: OpenAI content parts -> duck.ai parts ({type:'image'|'text', ...})
// ---------------------------------------------------------------------------

export async function imagePartFromUrl(url, fetchFn, { allowPrivate = false } = {}) {
  let mime = null;
  let dataUrl = null;
  if (/^data:/i.test(url)) {
    const m = url.match(/^data:([^;,]+)((?:;[^,;]*)?),/i);
    if (!m) throw new Error('invalid image data URL');
    mime = (m[1] || '').toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!/base64/i.test(m[2] || '')) {
      throw new Error('image data URL must be base64-encoded');
    }
    if (mime !== 'image/png' && mime !== 'image/webp' && mime !== 'image/jpeg') {
      throw new Error('unsupported image data URL: ' + (mime || 'unknown') + ' (use PNG/WebP/JPEG)');
    }
    const b64 = url.slice(url.indexOf(',') + 1);
    const estBytes = Math.floor((b64.length * 3) / 4);
    if (estBytes > MAX_IMAGE_BYTES) throw new Error('image too large');
    if (mime === 'image/jpeg') {
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > MAX_IMAGE_BYTES) throw new Error('image too large');
      dataUrl = jpegToPngDataUrl(buf, 1024);
      mime = 'image/png';
    } else {
      dataUrl = 'data:' + mime + ';base64,' + b64;
    }
  } else if (/^https?:\/\//i.test(url)) {
    if (!allowPrivate) {
      await assertSafeImageUrl(url, { resolveDns: !fetchFn });
    }
    const f = fetchFn || fetch;
    const timeoutSig = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined;
    const r = await f(url, { headers: { 'user-agent': 'headless-duckapi/1.4' }, signal: timeoutSig });
    if (!r.ok) throw new Error('failed to fetch image_url: HTTP ' + r.status);
    const cl = Number(r.headers.get('content-length') || 0);
    if (cl > MAX_IMAGE_BYTES) throw new Error('image too large');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) throw new Error('image too large');
    mime = sniffImageMime(buf) || (String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase());
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (mime !== 'image/png' && mime !== 'image/webp' && mime !== 'image/jpeg') {
      throw new Error('unsupported image type: ' + mime + ' (use PNG/WebP/JPEG)');
    }
    if (mime === 'image/jpeg') {
      dataUrl = jpegToPngDataUrl(buf, 1024); // duck.ai rejects JPEG parts
      mime = 'image/png';
    } else {
      dataUrl = 'data:' + mime + ';base64,' + buf.toString('base64');
    }
  } else {
    throw new Error('image_url.url must be a data: or http(s) URL');
  }

  const finalMime = (dataUrl.match(/^data:([^;,]+)/) || [])[1] || 'image/png';
  return { type: 'image', image: dataUrl, mimeType: finalMime };
}

async function normalizeMessage(content, fetchFn, role, opts) {
  if (content == null && role === 'assistant') return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new Error('message content must be a string or an array of parts');
  const out = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') throw new Error('invalid content part');
    if (part.type === 'text' && typeof part.text === 'string') {
      out.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
      out.push(await imagePartFromUrl(part.image_url.url, fetchFn, opts));
    } else if (part.type === 'input_text' && typeof part.text === 'string') {
      out.push({ type: 'text', text: part.text });
    } else if (part.type === 'input_image' && part.image_url && typeof part.image_url === 'string') {
      out.push(await imagePartFromUrl(part.image_url, fetchFn, opts));
    } else {
      throw new Error('unsupported content part type: ' + (part.type || JSON.stringify(part).slice(0, 40)));
    }
  }
  if (!out.length) throw new Error('message content is empty');
  return out;
}

// duck.ai's chat endpoint rejects role:"system" outright:
//   HTTP 400 {"action":"error","status":400,"type":"ERR_BAD_REQUEST"}
// Fold system/developer prompts into the first user turn.
function foldSystemPrompts(msgs) {
  const prompts = [];
  const out = [];
  for (const m of msgs) {
    if (m.role !== 'system') { out.push(m); continue; }
    const text = typeof m.content === 'string'
      ? m.content
      : m.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n\n');
    if (text.trim()) prompts.push(text);
  }
  if (!prompts.length) return out;
  const prefix = prompts.join('\n\n');
  const firstUser = out.find((m) => m.role === 'user');
  if (!firstUser) {
    out.unshift({ role: 'user', content: prefix });
  } else if (typeof firstUser.content === 'string') {
    firstUser.content = prefix + '\n\n' + firstUser.content;
  } else {
    firstUser.content = [{ type: 'text', text: prefix }, ...firstUser.content];
  }
  return out;
}

async function normalizeMessages(messages, fetchFn, opts) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('messages must be a non-empty array');
  const out = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') throw new Error('invalid message');
    let role = m.role;
    if (role === 'developer') role = 'system';
    if (!['system', 'user', 'assistant'].includes(role)) {
      throw new Error('unsupported role: ' + String(role) + ' (system, user, assistant are supported)');
    }
    out.push({ role, content: await normalizeMessage(m.content, fetchFn, role, opts) });
  }
  const folded = foldSystemPrompts(out);
  if (!folded.length) throw new Error('messages must contain at least one non-empty message');
  return folded;
}

// ---------------------------------------------------------------------------
// request handlers
// ---------------------------------------------------------------------------

async function handleModels(res, getModels) {
  const models = await getModels();
  const created = Math.floor(Date.now() / 1000);
  return sendJson(res, 200, {
    object: 'list',
    data: models.map((m) => modelPayload(m, created)),
  });
}

async function handleModelById(res, modelId, getModels) {
  const models = await getModels();
  const hit = models.find((m) => m.id.toLowerCase() === String(modelId || '').toLowerCase());
  if (!hit) {
    return sendError(res, 404, 'model not found: ' + String(modelId), 'invalid_request_error', 'model_not_found');
  }
  return sendJson(res, 200, modelPayload(hit, Math.floor(Date.now() / 1000)));
}


const PIPER_URL = process.env.PIPER_URL || 'http://127.0.0.1:5000';

function cleanForSpeech(s) {
  return String(s || '')
    .replace(/<citation[^>]*>[\s\S]*?<\/citation>/gi, '')
    .replace(/<citation[^>]*\/?>/gi, '')
    .replace(/\\\(|\\\)|\\\[|\\\]/g, '')
    .replace(/\\times/g, '×').replace(/\\cdot/g, '·')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchPiperVoices() {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 5000);
  try {
    const r = await fetch(PIPER_URL.replace(/\/+$/, '') + '/voices', { signal: ac.signal });
    if (!r.ok) throw new Error('TTS voices HTTP ' + r.status);
    const j = await r.json();
    const list = [];
    if (Array.isArray(j.kokoro)) {
      for (const v of j.kokoro) list.push({ id: v, engine: 'kokoro' });
    }
    if (Array.isArray(j.piper_ru)) {
      for (const v of j.piper_ru) list.push({ id: v, engine: 'piper' });
    }
    if (!list.length && Array.isArray(j.voices)) {
      for (const v of j.voices) list.push(typeof v === 'string' ? { id: v, engine: 'tts' } : v);
    }
    return { default: j.default || '', kokoro: j.kokoro || [], piper_ru: j.piper_ru || [], voices: list };
  } finally {
    clearTimeout(t);
  }
}

async function handleAudioVoices(res) {
  try {
    const data = await fetchPiperVoices();
    return sendJson(res, 200, data);
  } catch (e) {
    return sendError(res, 503, 'TTS voices unavailable: ' + ((e && e.message) || e), 'api_error');
  }
}

async function synthesizePiper(text, voice) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 15000);
  try {
    const payload = { text: cleanForSpeech(text).slice(0, 2000) };
    const v = String(voice || '').trim();
    if (v && v !== 'auto') payload.voice = v;
    const r = await fetch(PIPER_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!r.ok) {
      const msg = await r.text().catch(() => '');
      throw new Error('piper HTTP ' + r.status + (msg ? ': ' + msg.slice(0, 120) : ''));
    }
    return Buffer.from(await r.arrayBuffer());
  } finally {
    clearTimeout(t);
  }
}

async function handleAudioSpeech(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req, MAX_BODY)).toString('utf8') || '{}');
  } catch (e) {
    return sendError(res, 400, 'invalid JSON body: ' + (e && e.message ? e.message : e));
  }
  const input = String((body && (body.input || body.text)) || '').trim();
  if (!input) return sendError(res, 400, 'input text is required');
  const voice = String((body && (body.voice || body.audio_voice)) || '').trim();
  try {
    const wav = await synthesizePiper(input, voice);
    res.writeHead(200, {
      'content-type': 'audio/wav',
      'content-length': String(wav.length),
      'cache-control': 'no-store',
    });
    return res.end(wav);
  } catch (e) {
    return sendError(res, 503, 'TTS unavailable: ' + ((e && e.message) || e), 'api_error');
  }
}

async function handleChatCompletions(req, res, ctx) {
  const { getModels, chat, fetchFn, meta, strict, restrictedUntil, allowPrivateImageUrls } = ctx;
  const status = (s) => { if (meta) meta.status = s; return s; };
  let body;
  try {
    body = JSON.parse((await readBody(req, MAX_BODY)).toString('utf8') || '{}');
  } catch (e) {
    return sendError(res, status(400), 'invalid JSON body: ' + (e && e.message ? e.message : e));
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendError(res, status(400), 'request body must be a JSON object');
  }

  let messages;
  try {
    messages = await normalizeMessages(body.messages, fetchFn, { allowPrivate: !!allowPrivateImageUrls });
  } catch (e) {
    return sendError(res, status(400), (e && e.message) || 'invalid messages');
  }

  const models = await getModels();
  const model = resolveModel(body.model, models, strict, restrictedUntil);
  if (!model) {
    return sendError(res, status(404), 'model not found: ' + String(body.model) +
      '. Available: ' + models.map((m) => m.id).join(', '), 'invalid_request_error', 'model_not_found');
  }

  const explicitEffort = body.reasoning_effort != null;
  const requestedEffort = explicitEffort ? String(body.reasoning_effort) : undefined;
  const effort = resolveEffort(requestedEffort, model, { strict });
  if (effort === null) {
    return sendError(res, status(400), 'model ' + model.id + ' does not support reasoning_effort "' + requestedEffort +
      '" (supported: ' + (model.efforts || []).join(', ') + ')');
  }
  if (explicitEffort && effort !== requestedEffort) {
    log('[api] reasoning_effort "' + requestedEffort + '" unsupported by ' + model.id + ', using "' + effort + '"');
  }
  const wantImage = body.image === true;

  const params = {
    model: model.id,
    messages,
    effort,
    webSearch: body.web_search === true,
    image: wantImage,
    fetchFn,
    store: ctx.store || null,
    signal: undefined,
  };

  const stream = body.stream === true;
  const id = 'chatcmpl-' + randomUUID();
  const created = Math.floor(Date.now() / 1000);

  if (!stream) {
    try {
      const { result: out, modelUsed } = strict
        ? { result: await chat(params), modelUsed: model.id }
        : await chatWithFallback(params, model, models, chat, undefined, { restrictedUntil, requestedEffort });
      const text = (out && typeof out === 'object') ? (out.text || '') : String(out || '');
      const img = (out && typeof out === 'object' && out.image) ? out.image : null;
      const message = { role: 'assistant', content: text };
      if (img && img.b64) {
        message.images = ['data:image/' + (img.format || 'jpeg') + ';base64,' + img.b64];
      }
      const promptTokens = estimateTokens(JSON.stringify(messages));
      const completionTokens = estimateTokens(text);
      const extraAudio = {};
      if (body.audio === true && text.trim()) {
        try {
          const wav = await synthesizePiper(text, body.audio_voice || body.voice || '');
          extraAudio.audio_b64 = wav.toString('base64');
          extraAudio.audio_format = 'wav';
        } catch (ae) {
          extraAudio.audio_error = (ae && ae.message) || String(ae);
        }
      }
      return sendJson(res, status(200), {
        ...extraAudio,
        id,
        object: 'chat.completion',
        created,
        model: modelUsed,
        system_fingerprint: 'duckai',
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    } catch (e) {
      return upstreamError(res, e, status);
    }
  }

  // --- streaming (SSE, OpenAI chunk format) ---
  // Headers are held back until the first delta/chunk so pre-stream failures
  // (e.g. HTTP 429 rate limits) return a genuine HTTP status code instead of
  // a 200 OK empty stream.
  const controller = new AbortController();
  params.signal = controller.signal;

  const sseHeaders = {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  };
  let headersSent = false;
  const sendHead = () => {
    if (!headersSent) {
      headersSent = true;
      res.writeHead(status(200), sseHeaders);
    }
  };
  const send = (obj) => {
    sendHead();
    return res.write('data: ' + JSON.stringify(obj) + '\n\n');
  };
  let usedModelId = model.id; // corrected by fallback before any content streams
  const chunk = (delta, finish) => ({
    id, object: 'chat.completion.chunk', created, model: usedModelId, system_fingerprint: 'duckai',
    choices: [{ index: 0, delta, finish_reason: finish || null }],
  });

  let closed = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      closed = true;
      try { controller.abort(); } catch (e) {}
    }
  });

  let roleSent = false;
  const sendRole = () => {
    if (!roleSent) { roleSent = true; send(chunk({ role: 'assistant', content: '' })); }
  };

  try {
    let streamedDelta = false;
    const onDelta = (d) => {
      if (!closed) {
        streamedDelta = true;
        sendRole();
        send(chunk({ content: d }));
      }
    };
    const { result: out } = strict
      ? { result: await chat({ ...params, onDelta }) }
      : await chatWithFallback(
          { ...params, onDelta },
          model,
          models,
          chat,
          (mid) => { if (!streamedDelta) usedModelId = mid; },
          { restrictedUntil, requestedEffort }
        );
    if (closed) return;
    sendRole();
    const img = (out && typeof out === 'object' && out.image && out.image.b64) ? out.image : null;
    if (img) {
      send(chunk({ images: ['data:image/' + (img.format || 'jpeg') + ';base64,' + img.b64] }));
    }
    const text = (out && typeof out === 'object') ? (out.text || '') : String(out || '');
    send(chunk({}, 'stop'));
    if (body.stream_options && body.stream_options.include_usage) {
      const promptTokens = estimateTokens(JSON.stringify(messages));
      const completionTokens = estimateTokens(text);
      send({
        id,
        object: 'chat.completion.chunk',
        created,
        model: usedModelId,
        system_fingerprint: 'duckai',
        choices: [],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    if (closed || (e && (e.name === 'AbortError' || /aborted/i.test(String(e && e.message))))) {
      try { if (headersSent) res.end(); } catch (e2) {}
      return;
    }
    if (!headersSent) {
      return upstreamError(res, e, status);
    }
    // headers already sent — report the error as a final chunk + [DONE]
    try {
      const msg = (e && e.message) || String(e);
      const type = /HTTP 418|HTTP 429/.test(msg) || (e && (e.status === 418 || e.status === 429)) ? 'rate_limit_error'
        : /HTTP 400/.test(msg) || (e && e.status === 400) ? 'invalid_request_error' : 'api_error';
      send({ error: { message: msg, type, code: null } });
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (e2) { /* socket gone */ }
  }
}

function upstreamError(res, e, status) {
  const st = (s) => (typeof status === 'function' ? status(s) : s);
  const msg = (e && e.message) || String(e);
  if ((e && (e.status === 418 || e.status === 429)) || /HTTP 418|HTTP 429/.test(msg)) {
    const retryAfter = e && e.retryAfter != null ? e.retryAfter : null;
    if (retryAfter != null) res.setHeader('retry-after', String(retryAfter));
    return sendJson(res, st(429), {
      error: {
        message: 'duck.ai is rate-limiting this IP (' + msg + '). Wait a moment and retry.',
        type: 'rate_limit_error',
        code: null,
      },
      ...(retryAfter != null ? { retry_after: retryAfter } : {}),
    });
  }
  if ((e && e.status === 400) || /HTTP 400/.test(msg)) {
    return sendError(res, st(400), 'duck.ai rejected the request: ' + msg, 'invalid_request_error');
  }
  if (/HTTP \d{3}/.test(msg)) {
    return sendError(res, st(502), 'duck.ai upstream error: ' + msg, 'api_error');
  }
  return sendError(res, st(502), 'duck.ai request failed: ' + msg, 'api_error');
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------

export function startApiServer(opts = {}) {
  const apiKey = opts.apiKey !== undefined ? opts.apiKey : (process.env.API_KEY || '');
  const apiKeys = String(opts.apiKeys !== undefined ? opts.apiKeys : (process.env.API_KEYS || apiKey || ''))
    .split(',').map((s) => s.trim()).filter(Boolean);
  const rpmRaw = opts.rateLimitRpm !== undefined ? opts.rateLimitRpm : (process.env.RATE_LIMIT_RPM || '30');
  const rpm = parseInt(String(rpmRaw), 10);
  const buckets = new Map(); // key -> { tokens, last }
  const limiter = (key) => {
    if (!rpm || rpm <= 0 || !apiKeys.length || !key) return 0; // 0s = allowed
    const now = Date.now();
    const b = buckets.get(key) || { tokens: rpm, last: now };
    b.tokens = Math.min(rpm, b.tokens + ((now - b.last) / 60000) * rpm);
    b.last = now;
    if (b.tokens < 1) {
      buckets.set(key, b);
      return Math.max(1, Math.ceil(((1 - b.tokens) / rpm) * 60));
    }
    b.tokens -= 1;
    buckets.set(key, b);
    return 0;
  };
  const fetchFn = opts.fetchFn;
  const store = opts.store !== undefined ? opts.store : null;
  const strict = opts.strictModels !== undefined
    ? !!opts.strictModels
    : /^(1|true|yes)$/i.test(String(process.env.STRICT_MODELS || '').trim());
  const allowPrivateImageUrls = opts.allowPrivateImageUrls !== undefined ? !!opts.allowPrivateImageUrls : false;
  const chat = opts.chat || ((p) => duckai.chat(p));
  const getModels = makeModelCache({ fetchFn, listModels: opts.listModels });
  const restrictedUntil = new Map();
  const startedAt = Date.now();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch (e) {
      cors(res);
      return sendError(res, 400, 'malformed request path');
    }
    const t0 = Date.now();

    cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const done = (status) =>
      log('[api]', req.method, pathname, status, (Date.now() - t0) + 'ms');

    try {
      if (!authOk(req, apiKeys)) {
        done(401);
        return sendError(res, 401, 'invalid API key (set Authorization: Bearer <API_KEY> or x-api-key, or unset API_KEY on the server)', 'authentication_error');
      }
      const keyUsed = extractApiKey(req);
      const retryAfter = limiter(keyUsed);
      if (retryAfter > 0) {
        done(429);
        res.setHeader('retry-after', String(retryAfter));
        return sendError(res, 429, 'rate limit exceeded for this key — retry in ' + retryAfter + 's', 'rate_limit_error');
      }

      if (pathname === '/' || pathname === '/health') {
        done(200);
        return sendJson(res, 200, {
          ok: true,
          service: 'headless-duckapi',
          mode: 'api',
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
          endpoints: ['/v1/models', '/v1/chat/completions', '/v1/audio/speech', '/v1/audio/voices'],
          auth: apiKeys.length ? 'bearer' : 'open',
          persistence: store ? 'sqlite' : 'memory',
          strict_models: strict,
        });
      }

      if (pathname === '/v1/models' && (req.method === 'GET' || req.method === 'HEAD')) {
        try { await handleModels(res, getModels); done(200); } catch (e) { done(500); sendError(res, 500, (e && e.message) || String(e), 'api_error'); }
        return;
      }

      if (pathname.startsWith('/v1/models/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const modelId = pathname.slice('/v1/models/'.length);
        try { await handleModelById(res, modelId, getModels); done(res.statusCode || 200); } catch (e) { done(500); sendError(res, 500, (e && e.message) || String(e), 'api_error'); }
        return;
      }

      if (pathname === '/v1/audio/voices' && (req.method === 'GET' || req.method === 'HEAD')) {
        await handleAudioVoices(res);
        done(res.statusCode || 200);
        return;
      }

      if (pathname === '/v1/audio/speech' && req.method === 'POST') {
        await handleAudioSpeech(req, res);
        done(res.statusCode || 200);
        return;
      }

      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        const meta = {};
        await handleChatCompletions(req, res, {
          getModels, chat, fetchFn, store, meta, strict, restrictedUntil, allowPrivateImageUrls,
        });
        done(meta.status || 200);
        return;
      }

      done(404);
      return sendError(res, 404, 'unknown endpoint: ' + req.method + ' ' + pathname +
        ' (available: GET /v1/models, POST /v1/chat/completions, POST /v1/audio/speech, GET /health)', 'invalid_request_error', 'not_found');
    } catch (e) {
      done(500);
      try { sendError(res, 500, 'internal error: ' + ((e && e.message) || e), 'api_error'); } catch (e2) { /* headers sent */ }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const port = opts.port !== undefined ? opts.port : (parseInt(process.env.PORT || '8080', 10) || 8080);
    server.listen(port, '0.0.0.0', () => resolve(server));
  });
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const cmd = (process.argv[2] || '').toLowerCase();

  if (cmd === 'models') {
    const models = usableModels(await duckai.getModels().catch(() => FALLBACK_MODELS));
    for (const m of models) log((m.free ? '✓' : ' '), m.id, '—', m.name || '', m.image ? '[image]' : '');
    return;
  }

  if (cmd && cmd !== 'run') throw new Error('unknown command: ' + cmd + ' (use: node server/api.js [models|run])');

  const port = parseInt(process.env.PORT || '8080', 10) || 8080;
  let fetchFn;
  if (process.env.PROXY_URL) {
    fetchFn = await makeProxiedFetch(process.env.PROXY_URL);
    log('[api] duck.ai traffic via proxy: ' + redactProxyUrl(process.env.PROXY_URL));
  }

  let store = null;
  const persistFlag = /^(1|true|yes)$/i.test(String(process.env.PERSIST_TOKENS || '').trim());
  const hasDataDir = Boolean(String(process.env.DATA_DIR || '').trim());
  if (persistFlag || hasDataDir) {
    try {
      const { openApiStore } = await import('./api-store.js');
      store = await openApiStore(process.env.DATA_DIR);
      log('[api] token store: ' + store.file + ' (duck-api.db)');
    } catch (e) {
      log('[api] token store unavailable, using in-memory cache:', (e && e.message) || e);
      if (persistFlag) throw e;
    }
  }

  const server = await startApiServer({ port, fetchFn, store });
  const hasAuth = Boolean(String(process.env.API_KEYS || process.env.API_KEY || '').trim());
  log('duck.ai OpenAI-compatible API listening on http://0.0.0.0:' + port +
    (hasAuth ? ' (API_KEY: required)' : ' (API_KEY: not set — open to anyone with network access)'));
  log('POST /v1/chat/completions · GET /v1/models · GET /health — Ctrl+C to stop');

  const shutdown = () => {
    try { server.close(); } catch (e) {}
    try { if (store && store.close) store.close(); } catch (e) {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // keep the event loop alive
  await sleep(2147483647);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error('fatal:', (e && e.stack) || e);
    process.exit(1);
  });
}
