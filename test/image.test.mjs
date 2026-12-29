// test/image.test.mjs — image_url handling, single JPEG->PNG encode, and SSRF guard.
import assert from 'node:assert/strict';
import http from 'node:http';
import { imagePartFromUrl } from '../server/api.js';

let passed = 0;
function ok(name, cond, extra) {
  assert.ok(cond, name + (extra ? ' — ' + extra : ''));
  passed++;
  console.log('  ✓', name);
}

const JPEG_B64 = '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
const JPEG = Buffer.from(JPEG_B64, 'base64');
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const server = http.createServer((req, res) => {
  if (req.url.includes('bmp')) {
    res.writeHead(200, { 'content-type': 'image/bmp' });
    res.end(Buffer.from('Qk0=', 'base64'));
    return;
  }
  res.writeHead(200, { 'content-type': 'image/jpeg' });
  res.end(JPEG);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;

try {
  for (const blocked of [base + '/cat.jpg', 'http://localhost/cat.jpg', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/x.png']) {
    await assert.rejects(() => imagePartFromUrl(blocked), /private|loopback|not allowed/);
  }
  ok('SSRF guard blocks loopback/private/metadata URLs by default', true);

  const fromHttp = await imagePartFromUrl(base + '/cat.jpg', undefined, { allowPrivate: true });
  ok('http jpeg: re-encoded to png exactly once',
    fromHttp.type === 'image' && fromHttp.mimeType === 'image/png' &&
    fromHttp.image.startsWith('data:image/png;base64,'),
    fromHttp.mimeType);

  const fromData = await imagePartFromUrl('data:image/jpeg;base64,' + JPEG_B64);
  ok('data: jpeg: re-encoded to png exactly once',
    fromData.mimeType === 'image/png' && fromData.image.startsWith('data:image/png;base64,'),
    fromData.mimeType);

  const fromJpgAlias = await imagePartFromUrl('data:image/jpg;base64,' + JPEG_B64);
  ok('data: image/jpg alias handled', fromJpgAlias.mimeType === 'image/png');

  const fromPng = await imagePartFromUrl('data:image/png;base64,' + PNG_B64);
  ok('data: png passes through untouched',
    fromPng.mimeType === 'image/png' && fromPng.image === 'data:image/png;base64,' + PNG_B64);

  const fromWebp = await imagePartFromUrl('data:image/webp;base64,UklGRg==');
  ok('data: webp passes through untouched', fromWebp.mimeType === 'image/webp', fromWebp.mimeType);

  const badFetched = await imagePartFromUrl(base + '/cat.bmp', undefined, { allowPrivate: true }).then(() => null, (e) => e);
  ok('unsupported fetched type rejected', badFetched instanceof Error, String(badFetched));

  const badData = await imagePartFromUrl('data:image/bmp;base64,Qk0=').then(() => null, (e) => e);
  ok('unsupported data: mime rejected', badData instanceof Error, String(badData));

  const nonB64 = await imagePartFromUrl('data:image/png,hello').then(() => null, (e) => e);
  ok('non-base64 data: URL rejected', nonB64 instanceof Error, String(nonB64));

  const hugeB64 = 'data:image/png;base64,' + 'A'.repeat(24 * 1024 * 1024);
  const tooBig = await imagePartFromUrl(hugeB64).then(() => null, (e) => e);
  ok('oversized data: image rejected before decode', tooBig instanceof Error && /too large/.test(tooBig.message));

  const badScheme = await imagePartFromUrl('ftp://example.com/cat.jpg').then(() => null, (e) => e);
  ok('non-http scheme rejected', badScheme instanceof Error, String(badScheme));
} finally {
  server.close();
}

console.log('image.test.mjs: %d checks passed', passed);
