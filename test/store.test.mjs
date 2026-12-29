// test/store.test.mjs — api-store.js persists tokens in dedicated duck-api.db
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openApiStore } from '../server/api-store.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckapi-store-'));
let passed = 0;
function ok(name) { passed++; console.log('  ✓', name); }

try {
  const token = JSON.stringify({ v: 'challenge-token-abc', ts: Date.now() });
  const feMeta = JSON.stringify({ v: { feVersion: '2026.12-deadbeef', stack: 'Error' }, ts: Date.now() });

  const a = await openApiStore(dir);
  assert.equal(await a.get('duckai_token'), null);
  assert.ok(fs.existsSync(path.join(dir, 'duck-api.db')), 'must create duck-api.db');
  assert.equal(fs.existsSync(path.join(dir, 'duck.db')), false, 'must NEVER touch bot duck.db');
  ok('creates dedicated duck-api.db without touching duck.db');

  await a.set('duckai_token', token);
  await a.set('duckai_fe_meta', feMeta);
  a.close();

  const b = await openApiStore(dir);
  assert.equal(await b.get('duckai_token'), token);
  assert.equal(await b.get('duckai_fe_meta'), feMeta);
  ok('persists token and fe_meta across reopen');

  await b.set('duckai_token', null);
  assert.equal(await b.get('duckai_token'), null);
  assert.equal(await b.get('duckai_fe_meta'), feMeta);
  ok('set(key, null) deletes only that key');

  await b.set('duckai_token', 'first');
  await b.set('duckai_token', 'second');
  assert.equal(await b.get('duckai_token'), 'second');
  b.close();
  ok('overwrite updates row in place');
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (e) {}
}

console.log('store.test.mjs: %d checks passed', passed);
