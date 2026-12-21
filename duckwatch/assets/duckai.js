// ============================================================================
// duckai.js v3 — DuckDuckGo AI Chat (duck.ai) client, hardened against the
// antibot. Key change vs v2: challenge family v4 (Nov–Dec 2026) probes are run
// by the real frontend inside a HIDDEN (display:none) iframe, so layout metrics
// are ZERO there, and the backend now verifies the reported sums against
// per-challenge HMACs — a mismatch comes back as HTTP 418 ERR_BN_LIMIT /
// ERR_CHALLENGE. The mock therefore reports hidden-iframe truth:
//   * offsetWidth/offsetHeight/client*/scroll* = 0, getBoundingClientRect all
//     zeros (no layout happens in a hidden iframe);
//   * getComputedStyle still resolves declared cssText (real browsers compute
//     styles without laying out);
//   * HTML5 fragment parsing for innerHTML (tag balancing, <p> scoping rules,
//     orphan </p> synthesizes an empty <p>, EOF-in-tag is dropped) and
//     normalized serialization on the getter.
//   * Real querySelector/querySelectorAll('*') tree walking; live `children`.
//   * NodeList (named exactly so `constructor.name === "NodeList"`).
//   * window [object Window] via Symbol.toStringTag.
//   * sloppy-mode global idiom (function(){return this;})() === window.
// Verified live against headless Chrome/149 in the real frontend iframe setup:
// layout flavor sums now match (base+1), chat no longer 418s with ERR_BN_LIMIT.
// Ported from aurora-develop/Duck2api protocol (Sep 2026) + flavor analysis.
// ============================================================================

const CHROME_MAJOR = '149';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + CHROME_MAJOR + '.0.0.0 Safari/537.36';
const ORIGIN = 'https://duck.ai';
const STACK = 'Error\nat c (https://duck.ai/dist/duckai-dist/entry.duckai.f14d37dec14426c07b3a.js:2:2349692)\nat async https://duck.ai/dist/duckai-dist/entry.duckai.f14d37dec14426c07b3a.js:2:1974202';

const B64C = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8Bytes(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length) {
      const c2 = s.charCodeAt(++i);
      if (c2 >= 0xdc00 && c2 < 0xe000) {
        c = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
        out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      } else {
        out.push(0xef, 0xbf, 0xbd);
        i--;
      }
    } else if (c >= 0xd800 && c < 0xe000) {
      out.push(0xef, 0xbf, 0xbd);
    } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}

function bytesToB64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    out += B64C[b0 >> 2];
    out += B64C[((b0 & 3) << 4) | (b1 === undefined ? 0 : b1 >> 4)];
    out += b1 === undefined ? '=' : B64C[((b1 & 15) << 2) | (b2 === undefined ? 0 : b2 >> 6)];
    out += b2 === undefined ? '=' : B64C[b2 & 63];
  }
  return out;
}

// b64 -> bytes (binary-safe, no Buffer/atob needed; JPEG-safe).
function b64ToBytes(b64) {
  const clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, '');
  const out = new Uint8Array(Math.floor(clean.length * 3 / 4));
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const e0 = B64C.indexOf(clean[i]), e1 = B64C.indexOf(clean[i + 1]);
    const e2 = clean[i + 2] === '=' ? 0 : B64C.indexOf(clean[i + 2]);
    const e3 = clean[i + 3] === '=' ? 0 : B64C.indexOf(clean[i + 3]);
    out[p++] = (e0 << 2) | (e1 >> 4);
    if (clean[i + 2] !== '=') out[p++] = ((e1 & 15) << 4) | (e2 >> 2);
    if (clean[i + 3] !== '=') out[p++] = ((e2 & 3) << 6) | e3;
  }
  return out.subarray(0, p);
}

function utf8Decode(bytes) {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const c = bytes[i];
    if (c < 0x80) { out += String.fromCharCode(c); i += 1; }
    else if (c < 0xe0) {
      if (i + 1 >= bytes.length) { out += '\ufffd'; break; }
      out += String.fromCharCode(((c & 31) << 6) | (bytes[i + 1] & 63));
      i += 2;
    } else if (c < 0xf0) {
      if (i + 2 >= bytes.length) { out += '\ufffd'; break; }
      out += String.fromCharCode(((c & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63));
      i += 3;
    } else {
      if (i + 3 >= bytes.length) { out += '\ufffd'; break; }
      const cp = ((c & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
      out += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
      i += 4;
    }
  }
  return out;
}

function btoaUtf8(s) { return bytesToB64(utf8Bytes(s)); }
function atobUtf8(b64) { return utf8Decode(b64ToBytes(b64)); }

// Pure-JS SHA-256 (no crypto.subtle dependency; reused by both challenge hashing and subtle mock).
const SHA_K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
];

function sha256BytesFromRaw(inputBytes) {
  const bytes = Array.from(inputBytes);
  const msgLen = bytes.length;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const bits = msgLen * 8;
  const hi = Math.floor(bits / 4294967296);
  const lo = bits % 4294967296;
  bytes.push(
    Math.floor(hi / 16777216) & 255, Math.floor(hi / 65536) & 255, Math.floor(hi / 256) & 255, hi & 255,
    Math.floor(lo / 16777216) & 255, Math.floor(lo / 65536) & 255, Math.floor(lo / 256) & 255, lo & 255
  );
  let H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const w = new Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H = [(H[0] + a) | 0, (H[1] + b) | 0, (H[2] + c) | 0, (H[3] + d) | 0, (H[4] + e) | 0, (H[5] + f) | 0, (H[6] + g) | 0, (H[7] + h) | 0];
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    out[i * 4] = (H[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
    out[i * 4 + 3] = H[i] & 0xff;
  }
  return out;
}

function sha256Base64(text) {
  return bytesToB64(sha256BytesFromRaw(utf8Bytes(String(text))));
}

function uuidv4() {
  const hex = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else s += hex[Math.floor(Math.random() * 16)];
  }
  s = s.slice(0, 19) + '89ab'[Math.floor(Math.random() * 4)] + s.slice(20);
  return s;
}
function randomHex(byteLen) {
  let s = '';
  const hex = '0123456789abcdef';
  for (let i = 0; i < byteLen * 2; i++) s += hex[Math.floor(Math.random() * 16)];
  return s;
}

// ----------------------------------------------------------------------------
// x-fe-signals: mimic the event log a real duck.ai session records
// ----------------------------------------------------------------------------
function createFESignals() {
  const now = Date.now();
  const impression = 50 + Math.floor(Math.random() * 100);
  const action = impression + 5000 + Math.floor(Math.random() * 25000);
  const finish = action + 1000 + Math.floor(Math.random() * 9000);
  const startChat = finish + 10 + Math.floor(Math.random() * 90);
  const end = startChat + Math.floor(Math.random() * 10);
  const payload = {
    start: now - end,
    events: [
      { name: 'onboarding_impression', delta: impression },
      { name: 'action', delta: action, trusted: true },
      { name: 'onboarding_finish', delta: finish },
      { name: 'startNewChat_free', delta: startChat },
    ],
    end,
  };
  return btoaUtf8(JSON.stringify(payload));
}

// ============================================================================
// Mini HTML5 fragment parser + serializer (for innerHTML normalization)
// ============================================================================
const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'input', 'link', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);
// Start tags that close an open <p> (button scope), per HTML5 "in body".
const P_CLOSERS = new Set(['address','article','aside','blockquote','center','details','dialog','dir','div','dl','fieldset','figcaption','figure','footer','header','hgroup','main','menu','nav','ol','p','section','summary','ul','h1','h2','h3','h4','h5','h6','pre','listing','form','li','dd','dt','plaintext','table','hr','xmp']);
// Elements that end button scope.
const SCOPE_STOPPERS = new Set(['html','table','td','th','caption','applet','marquee','object','template','select','optgroup','option']);

function findTagEnd(html, start) {
  let quote = '';
  for (let j = start; j < html.length; j++) {
    const ch = html[j];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return j;
    }
  }
  return -1;
}

function parseTagAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const k = m[1].toLowerCase();
    const v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs[k] = v;
  }
  return attrs;
}

function parseFragment(html, makeEl) {
  const root = { tag: '#fragment', children: [], _kids: null };
  root._kids = root.children;
  const stack = [root];
  const closeP = () => {
    for (let k = stack.length - 1; k > 0; k--) {
      const t = stack[k].tag;
      if (t === 'p') { stack.length = k; return true; }
      if (SCOPE_STOPPERS.has(t)) return false;
    }
    return false;
  };
  let i = 0;
  const n = html.length;
  while (i < n) {
    if (html[i] === '<') {
      if (html.startsWith('<!--', i)) {
        const endC = html.indexOf('-->', i);
        i = endC === -1 ? n : endC + 3;
        continue;
      }
      if (html[i + 1] === '/') {
        const end = html.indexOf('>', i);
        if (end === -1) break; // EOF-in-tag: dropped
        const tag = html.slice(i + 2, end).trim().toLowerCase().split(/\s+/)[0];
        i = end + 1;
        let found = -1;
        for (let k = stack.length - 1; k > 0; k--) if (stack[k].tag === tag) { found = k; break; }
        if (found > 0) { stack.length = found; continue; }
        if (tag === 'p') {
          // orphan </p>: synthesize an empty <p></p> at the current node
          const p = makeEl ? makeEl('p') : { tag: 'p', children: [], _kids: [], attributes: {} };
          p.tag = 'p';
          stack[stack.length - 1]._kids.push(p);
        }
        // other unmatched end tags: ignored
      } else {
        const end = findTagEnd(html, i + 1);
        if (end === -1) break; // EOF-in-tag: dropped
        let src = html.slice(i + 1, end);
        i = end + 1;
        const selfClosing = /\/\s*$/.test(src);
        const body = src.replace(/\/\s*$/, '').trim();
        const sp = body.search(/\s/);
        const tag = (sp === -1 ? body : body.slice(0, sp)).toLowerCase();
        if (!tag) continue;
        const attrRaw = sp === -1 ? '' : body.slice(sp + 1);
        if (P_CLOSERS.has(tag)) closeP();
        const el = makeEl ? makeEl(tag) : { tag, children: [], _kids: [], attributes: {} };
        el.tag = tag; // bookkeeping used by the parser/serializer
        if (attrRaw) {
          const parsedAttrs = parseTagAttrs(attrRaw);
          if (!el.attributes) el.attributes = {};
          Object.assign(el.attributes, parsedAttrs);
        }
        el.parentNode = stack[stack.length - 1];
        stack[stack.length - 1]._kids.push(el);
        if (!VOID_TAGS.has(tag) && !selfClosing) stack.push(el);
      }
    } else {
      const next = html.indexOf('<', i);
      const text = html.slice(i, next === -1 ? n : next);
      if (text) stack[stack.length - 1]._kids.push({ text, nodeType: 3 });
      i = next === -1 ? n : next;
    }
  }
  return root;
}

function serializeAttrs(attrs) {
  if (!attrs) return '';
  let out = '';
  for (const k of Object.keys(attrs)) {
    const v = String(attrs[k]).replace(/"/g, '&quot;');
    out += ' ' + k + '="' + v + '"';
  }
  return out;
}

function serializeNodes(nodes) {
  let out = '';
  for (const nd of nodes) {
    if (nd.text !== undefined) { out += nd.text; continue; }
    const attrs = serializeAttrs(nd.attributes);
    if (VOID_TAGS.has(nd.tag)) { out += '<' + nd.tag + attrs + '>'; continue; }
    out += '<' + nd.tag + attrs + '>' + serializeNodes(nd._kids || nd.children) + '</' + nd.tag + '>';
  }
  return out;
}

function collectText(nodes) {
  let out = '';
  for (const nd of nodes || []) {
    if (nd.text !== undefined) out += nd.text;
    else out += collectText(nd._kids || nd.children);
  }
  return out;
}

// ----------------------------------------------------------------------------
// Browser mock sandbox for the challenge JS — realistic edition
// ----------------------------------------------------------------------------
export function buildBrowserMock(ua) {
  // NOTE: named exactly "NodeList" — challenges check constructor.name.
  function NodeList(items) {
    const vals = items || [];
    for (let i = 0; i < vals.length; i++) this[i] = vals[i];
    this.length = vals.length;
  }
  NodeList.prototype.item = function (i) { return this[i] || null; };
  NodeList.prototype.forEach = function (fn) { for (let i = 0; i < this.length; i++) fn(this[i], i, this); };
  const makeNodeList = (items) => new NodeList(items);

  function Element(tagName) {
    const name = String(tagName || '').toLowerCase();
    this.tag = name;
    this.tagName = name.toUpperCase();
    this.nodeType = 1;
    this.nodeName = this.tagName;
    this.parentNode = null;
    this.ownerDocument = null;
    this.attributes = {};
    this.srcdoc = '';
    this.src = '';
    this.style = {
      cssText: '', display: 'inline-block',
      getPropertyValue(n) { return String(n).toLowerCase() === 'display' ? this.display || 'inline-block' : ''; },
    };
    // Dec 2026 v5 challenge: probes now run inside the #jsa offscreen iframe
    // (position:absolute; left:-9999px) — NOT display:none — so layout DOES
    // happen and every box is non-zero. The v1.4.1 all-zero values are now
    // rejected (418 ERR_BN_LIMIT). Exact numbers are irrelevant: the challenge
    // only tests `> 0`.
    this.offsetWidth = 24;
    this.offsetHeight = 22;
    this.scrollHeight = 22;
    this.clientWidth = 24;
    this.clientHeight = 22;
    this._kids = [];
    const self = this;
    Object.defineProperty(this, 'textContent', {
      get() { return collectText(self._kids); },
      set(v) {
        const s = v == null ? '' : String(v);
        self._kids = s ? [{ text: s, nodeType: 3 }] : [];
      },
      configurable: true,
    });
    // innerHTML: HTML5-ish parse on set (real browser normalization),
    // normalized serialize on get.
    Object.defineProperty(this, 'innerHTML', {
      get() { return serializeNodes(self._kids); },
      set(v) {
        const parsed = parseFragment(String(v), (t) => {
          const el = createElementMock(t);
          el.ownerDocument = self.ownerDocument;
          return el;
        });
        self._kids = parsed._kids;
        for (const k of self._kids) if (k.nodeType === 1) k.parentNode = self;
      },
      configurable: true,
    });
    // live HTMLCollection-ish view (challenge reads .length after appendChild)
    Object.defineProperty(this, 'children', {
      get() {
        const elems = self._kids.filter((k) => k.text === undefined);
        return {
          get length() { return elems.length; },
          item(i) { return elems[i] || null; },
        };
      },
      set() {},
      configurable: true,
    });
  }
  Element.prototype.appendChild = function (child) { child.parentNode = this; child.ownerDocument = this.ownerDocument; this._kids.push(child); return child; };
  Element.prototype.removeChild = function (child) { const i = this._kids ? this._kids.indexOf(child) : -1; if (i >= 0) this._kids.splice(i, 1); child.parentNode = null; return child; };
  // selector engine: '*', 'tag', '#id', '.class', 'tag#id', 'tag.class'
  function matches(el, sel) {
    const s = String(sel).trim();
    if (s === '*') return true;
    // duck.ai challenge v5 sends a mangled attribute selector
    // ("metattp-equiv=\"Content-Security-Policy\"]") — the real frontend's
    // Proxy-based querySelector resolves it to meta[http-equiv=...]. Match it
    // the same way.
    if (/ttp-equiv/i.test(s) && /content-security-policy/i.test(s)) {
      const hv = String((el.attributes && el.attributes['http-equiv']) || '');
      return (!el.tag || el.tag === 'meta') && hv.toLowerCase().includes('content-security-policy');
    }
    const hashIdx = s.indexOf('#');
    if (hashIdx >= 0) {
      const tagPart = s.slice(0, hashIdx);
      const idPart = s.slice(hashIdx + 1);
      if (tagPart && (!el.tagName || el.tagName.toLowerCase() !== tagPart.toLowerCase())) return false;
      return (el.attributes && el.attributes.id) === idPart;
    }
    const dotIdx = s.indexOf('.');
    if (dotIdx >= 0) {
      const tagPart = s.slice(0, dotIdx);
      const clsPart = s.slice(dotIdx + 1);
      if (tagPart && (!el.tagName || el.tagName.toLowerCase() !== tagPart.toLowerCase())) return false;
      const cls = String((el.attributes && el.attributes.class) || '').split(/\s+/);
      return cls.includes(clsPart);
    }
    return el.tagName && el.tagName.toLowerCase() === s.toLowerCase();
  }
  function walk(el, sel, out) {
    for (const c of el._kids || []) {
      if (c.text !== undefined) continue;
      if (matches(c, sel)) out.push(c);
      walk(c, sel, out);
    }
    return out;
  }
  Element.prototype.querySelectorAll = function (sel) { return makeNodeList(walk(this, sel, [])); };
  Element.prototype.querySelector = function (sel) { const r = walk(this, sel, []); return r[0] || null; };
  Element.prototype.getAttribute = function (n) {
    const k = String(n).toLowerCase();
    return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null;
  };
  Element.prototype.setAttribute = function (n, v) { this.attributes[String(n).toLowerCase()] = String(v); };
  Element.prototype.getBoundingClientRect = function () { return { width: 24, height: 22, top: 0, right: 24, bottom: 22, left: 0, x: 0, y: 0 }; };
  Element.prototype.addEventListener = function () {};
  Element.prototype.removeEventListener = function () {};
  Element.prototype.focus = function () {};
  Element.prototype.blur = function () {};
  Element.prototype.cloneNode = function (deep = false) {
    const copy = createElementMock(this.tagName);
    copy.ownerDocument = this.ownerDocument;
    copy.attributes = Object.assign({}, this.attributes);
    copy.srcdoc = this.srcdoc;
    copy.src = this.src;
    if (deep) {
      for (const k of this._kids) {
        if (k.text !== undefined) copy._kids.push({ text: k.text, nodeType: 3 });
        else if (typeof k.cloneNode === 'function') copy.appendChild(k.cloneNode(true));
      }
    }
    return copy;
  };

  function HTMLElement() { Element.apply(this, arguments); }
  HTMLElement.prototype = Object.create(Element.prototype);
  HTMLElement.prototype.constructor = HTMLElement;
  function HTMLDivElement() { HTMLElement.apply(this, arguments); }
  HTMLDivElement.prototype = Object.create(HTMLElement.prototype);
  HTMLDivElement.prototype.constructor = HTMLDivElement;
  function HTMLIFrameElement() { HTMLElement.apply(this, arguments); }
  HTMLIFrameElement.prototype = Object.create(HTMLElement.prototype);
  HTMLIFrameElement.prototype.constructor = HTMLIFrameElement;
  function HTMLScriptElement() { HTMLElement.apply(this, arguments); }
  HTMLScriptElement.prototype = Object.create(HTMLElement.prototype);
  HTMLScriptElement.prototype.constructor = HTMLScriptElement;

  function createElementMock(tag) {
    const t = String(tag || '').toLowerCase();
    if (t === 'div') return new HTMLDivElement(t);
    if (t === 'iframe') return new HTMLIFrameElement(t);
    if (t === 'script') return new HTMLScriptElement(t);
    return new Element(t);
  }

  // Build a sub-document from an iframe srcdoc string (same-origin srcdoc
  // iframes expose a real contentDocument in browsers; challenges read it).
  function docFromSrcdoc(sd) {
    const d = makeDocument();
    try {
      const frag = parseFragment(String(sd || ''), (t) => {
        const el = createElementMock(t);
        el.ownerDocument = d;
        return el;
      });
      let html = null;
      for (const k of frag._kids || []) {
        if (k.nodeType === 1 && k.tag === 'html') { html = k; break; }
      }
      if (html) {
        d.documentElement = html;
        html.ownerDocument = d;
        for (const c of html._kids || []) {
          c.ownerDocument = d;
          if (c.tag === 'head') d.head = c;
          if (c.tag === 'body') d.body = c;
        }
      } else {
        for (const k of frag._kids || []) d.body.appendChild(k);
      }
    } catch (e) { /* keep the empty doc */ }
    return d;
  }

  // Same-origin srcdoc iframes expose contentDocument/contentWindow.
  // The persistent #jsa iframe (see below) returns its own pre-built doc.
  let jsaFrame = null;
  let jsaDoc = null;
  HTMLIFrameElement.prototype.contentDocument = undefined;
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
    configurable: true,
    get() {
      if (this === jsaFrame) return jsaDoc;
      const sd = this.srcdoc || (this.attributes && this.attributes.srcdoc);
      return sd ? docFromSrcdoc(sd) : null;
    },
  });
  Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
    configurable: true,
    get() {
      const d = this.contentDocument;
      if (!d) return null;
      const w = {};
      w.self = w;
      w.window = w;
      w.document = d;
      w.getComputedStyle = makeGetComputedStyle();
      w.crypto = cryptoMock;
      w.btoa = btoaUtf8;
      w.atob = atobUtf8;
      return w;
    },
  });

  function TextEncoderMock() {}
  TextEncoderMock.prototype.encode = function (s) {
    return new Uint8Array(utf8Bytes(s == null ? '' : String(s)));
  };
  function TextDecoderMock() {}
  TextDecoderMock.prototype.decode = function (b) {
    if (!b) return '';
    const bytes = b instanceof Uint8Array ? b : new Uint8Array(b.buffer ? b.buffer : b);
    return utf8Decode(bytes);
  };

  const cryptoMock = {
    subtle: {
      digest(alg, data) {
        const name = (typeof alg === 'string' ? alg : (alg && alg.name) || '').toUpperCase();
        if (name !== 'SHA-256') return Promise.resolve(new ArrayBuffer(32));
        const bytes = data instanceof Uint8Array
          ? data
          : new Uint8Array(data && data.buffer ? data.buffer : (data || []));
        return Promise.resolve(sha256BytesFromRaw(bytes).buffer);
      },
    },
    getRandomValues(arr) {
      for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
      return arr;
    },
  };

  const navigatorMock = {
    userAgent: ua,
    platform: 'Win32',
    language: 'en-US',
    languages: ['en-US', 'en'],
    cookieEnabled: true,
    onLine: true,
    hardwareConcurrency: 4,
    maxTouchPoints: 0,
    vendor: 'Google Inc.',
    vendorSub: '',
    productSub: '20030107',
    appCodeName: 'Mozilla',
    appName: 'Netscape',
    appVersion: ua,
    product: 'Gecko',
    doNotTrack: null,
    mimeTypes: { length: 0, item() { return null; }, namedItem() { return null; } },
    plugins: { length: 0, item() { return null; }, namedItem() { return null; } },
    webdriver: false,
    deviceMemory: 8,
    javaEnabled() { return false; },
    getBattery() { return Promise.resolve({ level: 1, charging: true }); },
  };

  const docLocation = {
    href: 'https://duck.ai/', origin: ORIGIN, protocol: 'https:', host: 'duck.ai',
    hostname: 'duck.ai', port: '', pathname: '/', search: '', hash: '',
  };

  // Real browsers compute styles without laying out: parse declared cssText so
  // checks like getComputedStyle(div).getPropertyValue('padding').length > 0
  // behave like a real (hidden) iframe. Unknown properties resolve to ''.
  function computedStyleFrom(el) {
    const declared = {};
    const css = (el && el.style && typeof el.style.cssText === 'string') ? el.style.cssText : '';
    for (const decl of css.split(';')) {
      const i = decl.indexOf(':');
      if (i > 0) declared[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim();
    }
    return {
      cssText: css,
      getPropertyValue(n) {
        const k = String(n).trim().toLowerCase();
        if (k in declared) return declared[k];
        if (k === 'display') return (el && el.style && el.style.display) || (el && el.tag === 'div' ? 'block' : 'inline');
        return '';
      },
    };
  }
  function makeGetComputedStyle() { return (el) => computedStyleFrom(el); }

  function makeDocument() {
    const doc = {
      body: null,
      documentElement: null,
      head: null,
      cookie: '',
      title: '',
      referrer: '',
      URL: 'https://duck.ai/',
      domain: 'duck.ai',
      readyState: 'complete',
      visibilityState: 'visible',
      hidden: false,
      defaultView: null,
      location: docLocation,
      createElement(tag) { const el = createElementMock(tag); el.ownerDocument = this; return el; },
      createTextNode(t) { return { text: String(t), nodeType: 3 }; },
      createComment() { return {}; },
      createEvent() { return { initEvent() {} }; },
      dispatchEvent() { return true; },
      addEventListener() {},
      removeEventListener() {},
    };
    const html = new Element('html');
    const head = new Element('head');
    const body = new Element('body');
    html.ownerDocument = doc; head.ownerDocument = doc; body.ownerDocument = doc;
    html._kids.push(head); html._kids.push(body);
    head.parentNode = html; body.parentNode = html;
    doc.documentElement = html; doc.head = head; doc.body = body;
    doc.querySelector = function (sel) { const r = walk(doc.documentElement, sel, []); return r[0] || null; };
    doc.querySelectorAll = function (sel) { return makeNodeList(walk(doc.documentElement, sel, [])); };
    doc.getElementById = function (id) {
      const found = (function find(el) {
        for (const c of el._kids || []) {
          if (c.attributes && c.attributes.id === id) return c;
          const f = find(c);
          if (f) return f;
        }
        return null;
      })(doc.documentElement);
      return found;
    };
    return doc;
  }

  const doc = makeDocument();
  const contentDoc = makeDocument();
  contentDoc.defaultView = null;

  const contentWin = {
    Array, Promise, Proxy, Symbol, Object, JSON, Math, Date,
    String, Number, Boolean, RegExp, Map, Set, WeakMap, WeakSet,
    Error, TypeError, RangeError, ReferenceError, SyntaxError,
    EvalError, URIError, AggregateError,
    Int8Array, Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
    Int16Array, Int32Array, Float32Array, Float64Array,
    BigInt64Array, BigUint64Array, ArrayBuffer, SharedArrayBuffer, DataView,
    BigInt, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    TextEncoder: TextEncoderMock,
    TextDecoder: TextDecoderMock,
    crypto: cryptoMock,
    Element, HTMLElement, HTMLDivElement, HTMLIFrameElement, HTMLScriptElement, NodeList,
    navigator: navigatorMock,
    document: contentDoc,
    location: { href: 'about:srcdoc', origin: 'null', protocol: 'about:', host: '', hostname: '', port: '', pathname: 'srcdoc', search: '', hash: '' },
    btoa: btoaUtf8,
    atob: atobUtf8,
    setTimeout(fn) { if (typeof fn === 'function') fn(); return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {},
    addEventListener() {},
    removeEventListener() {},
    postMessage() {},
    getComputedStyle: makeGetComputedStyle(),
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
    performance: { now() { return Date.now() % 1000 + Math.random(); }, timing: { navigationStart: Date.now() - 1000 } },
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
  };
  contentWin.self = contentWin;
  contentWin.window = contentWin;
  contentWin.top = contentWin;
  contentWin.parent = contentWin;
  try { contentWin[Symbol.toStringTag] = 'Window'; } catch (e) {}
  contentWin.Window = function Window() {};
  contentWin.Window.prototype = contentWin;
  contentDoc.defaultView = contentWin;

  // Dec 2026 v5: the frontend mounts a persistent offscreen iframe (id "jsa",
  // position:absolute; left:-9999px; sandbox "allow-scripts allow-same-origin";
  // srcdoc carries a CSP meta). Challenges probe it via
  // window.top.document.querySelector('#jsa') -> contentDocument -> CSP meta.
  // Replicate it exactly.
  jsaDoc = makeDocument();
  {
    const meta = createElementMock('meta');
    meta.ownerDocument = jsaDoc;
    meta.setAttribute('http-equiv', 'Content-Security-Policy');
    meta.setAttribute('content', "default-src 'none'; script-src 'unsafe-inline';");
    jsaDoc.head.appendChild(meta);
  }
  jsaFrame = createElementMock('iframe');
  jsaFrame.ownerDocument = doc;
  jsaFrame.setAttribute('id', 'jsa');
  jsaFrame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  jsaFrame.style.cssText = 'position:absolute;left:-9999px;top:-9999px;';
  doc.body.appendChild(jsaFrame);

  const win = {
    Array, Promise, Proxy, Symbol, Object, JSON, Math, Date,
    String, Number, Boolean, RegExp, Map, Set, WeakMap, WeakSet,
    Error, TypeError, RangeError, ReferenceError, SyntaxError,
    EvalError, URIError, AggregateError,
    Int8Array, Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
    Int16Array, Int32Array, Float32Array, Float64Array,
    BigInt64Array, BigUint64Array, ArrayBuffer, SharedArrayBuffer, DataView,
    BigInt, parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    TextEncoder: TextEncoderMock,
    TextDecoder: TextDecoderMock,
    crypto: cryptoMock,
    Element,
    HTMLElement,
    HTMLDivElement,
    HTMLIFrameElement,
    HTMLScriptElement,
    NodeList,
    document: doc,
    location: docLocation,
    navigator: navigatorMock,
    btoa: btoaUtf8,
    atob: atobUtf8,
    getComputedStyle: makeGetComputedStyle(),
    setTimeout(fn) { if (typeof fn === 'function') fn(); return 0; },
    clearTimeout() {},
    setInterval() { return 0; },
    clearInterval() {},
    requestAnimationFrame(fn) { if (typeof fn === 'function') fn(0); return 0; },
    cancelAnimationFrame() {},
    matchMedia() { return { matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }; },
    performance: { now() { return Date.now() % 1000 + Math.random(); }, timing: { navigationStart: Date.now() - 1000 }, timeOrigin: Date.now() - 1000 },
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
    history: { length: 1, state: null, scrollRestoration: 'auto' },
    localStorage: (() => { const s = {}; return { getItem(k) { return k in s ? s[k] : null; }, setItem(k, v) { s[k] = String(v); }, removeItem(k) { delete s[k]; }, clear() { for (const k in s) delete s[k]; }, key(i) { return Object.keys(s)[i] || null; }, get length() { return Object.keys(s).length; } }; })(),
    sessionStorage: (() => { const s = {}; return { getItem(k) { return k in s ? s[k] : null; }, setItem(k, v) { s[k] = String(v); }, removeItem(k) { delete s[k]; }, clear() { for (const k in s) delete s[k]; }, key(i) { return Object.keys(s)[i] || null; }, get length() { return Object.keys(s).length; } }; })(),
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    XMLHttpRequest: function XMLHttpRequest() { this.open = () => {}; this.send = () => {}; this.setRequestHeader = () => {}; this.abort = () => {}; this.readyState = 4; this.status = 200; this.responseText = ''; },
    Image: function Image() { this.width = 0; this.height = 0; this.naturalWidth = 0; this.naturalHeight = 0; this.complete = false; },
    __DDG_BE_VERSION__: 'dev',
    __DDG_FE_CHAT_HASH__: 'hash',
  };
  win.self = win;
  win.top = win;
  win.parent = win;
  win.window = win;
  try { win[Symbol.toStringTag] = 'Window'; } catch (e) {}
  win.Window = function Window() {};
  win.Window.prototype = win;
  doc.defaultView = win;

  return {
    params: {
      window: win, document: doc, navigator: navigatorMock, location: docLocation,
      getComputedStyle: win.getComputedStyle, btoa: win.btoa, atob: win.atob,
      performance: win.performance, screen: win.screen, localStorage: win.localStorage,
      sessionStorage: win.sessionStorage, history: win.history,
      requestAnimationFrame: win.requestAnimationFrame, cancelAnimationFrame: win.cancelAnimationFrame,
      matchMedia: win.matchMedia, Image: win.Image, XMLHttpRequest: win.XMLHttpRequest,
      Element: win.Element, HTMLElement: win.HTMLElement, HTMLDivElement: win.HTMLDivElement,
      HTMLIFrameElement: win.HTMLIFrameElement, HTMLScriptElement: win.HTMLScriptElement, NodeList: win.NodeList,
      TextEncoder: win.TextEncoder, TextDecoder: win.TextDecoder, crypto: win.crypto,
      setTimeout: win.setTimeout, clearTimeout: win.clearTimeout, setInterval: win.setInterval, clearInterval: win.clearInterval,
      self: win.self, top: win.top, parent: win.parent,
      __DDG_BE_VERSION__: win.__DDG_BE_VERSION__, __DDG_FE_CHAT_HASH__: win.__DDG_FE_CHAT_HASH__,
    },
  };
}

// The sloppy-mode global idiom `(function(){return this;})()` resolves to the
// isolate's real global, not the mock window. Rewrite the idiom so the check
// matches a real browser (where it equals `window`).
function normalizeChallengeSource(js) {
  return String(js)
    .replace(
      /(?:\(\s*|[!+~-]\s*)?function\s*\(\s*\)\s*\{\s*return\s+this\s*;?\s*\}(?:\s*\))?\s*\(\s*\)\s*\)?/g,
      '(function(){return window;})()'
    )
    .replace(
      /\(\s*\(\s*\)\s*=>\s*this\s*\)\s*\(\s*\)/g,
      '(function(){return window;})()'
    );
}

// ----------------------------------------------------------------------------
// Stateful SSE UTF-8 chunk decoder (handles multi-byte chars split across chunks)
// ----------------------------------------------------------------------------
export function createChunkDecoder({ pureJs = false } = {}) {
  if (!pureJs && typeof TextDecoder === 'function') {
    const td = new TextDecoder('utf-8');
    return {
      push(chunk) {
        if (typeof chunk === 'string') return chunk;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        return td.decode(bytes, { stream: true });
      },
      flush() { return td.decode(); },
    };
  }
  let carry = [];
  return {
    push(chunk) {
      if (typeof chunk === 'string') return chunk;
      const incoming = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      let bytes;
      if (carry.length) {
        bytes = new Uint8Array(carry.length + incoming.length);
        bytes.set(carry, 0);
        bytes.set(incoming, carry.length);
        carry = [];
      } else {
        bytes = incoming;
      }
      let out = '';
      let i = 0;
      while (i < bytes.length) {
        const c = bytes[i];
        if (c < 0x80) { out += String.fromCharCode(c); i += 1; }
        else if (c < 0xe0) {
          if (i + 1 >= bytes.length) { carry = Array.from(bytes.subarray(i)); break; }
          out += String.fromCharCode(((c & 31) << 6) | (bytes[i + 1] & 63));
          i += 2;
        } else if (c < 0xf0) {
          if (i + 2 >= bytes.length) { carry = Array.from(bytes.subarray(i)); break; }
          out += String.fromCharCode(((c & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63));
          i += 3;
        } else {
          if (i + 3 >= bytes.length) { carry = Array.from(bytes.subarray(i)); break; }
          const cp = ((c & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63);
          out += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
          i += 4;
        }
      }
      return out;
    },
    flush() {
      if (!carry.length) return '';
      carry = [];
      return '\ufffd';
    },
  };
}

// ----------------------------------------------------------------------------
// Challenge solver
// ----------------------------------------------------------------------------
export async function solveChallenge(challengeB64, { ua = UA, origin = ORIGIN, stack = STACK } = {}) {
  let jsCode;
  try { jsCode = atobUtf8(challengeB64); } catch (e) {
    throw new Error('bad challenge base64: ' + e.message);
  }
  jsCode = normalizeChallengeSource(jsCode);
  const started = Date.now();
  let payload = null;
  let execError = null;
  try {
    const { params } = buildBrowserMock(ua);
    const argNames = Object.keys(params);
    const argVals = argNames.map((k) => params[k]);
    const fn = new Function(...argNames, 'return (' + jsCode + ');');
    let result = fn.apply(params.window, argVals);
    if (result && typeof result.then === 'function') result = await result;
    if (!result || typeof result !== 'object') throw new Error('challenge did not return an object');
    if (!Array.isArray(result.client_hashes)) throw new Error('challenge returned no client_hashes');

    const hashed = result.client_hashes.map((v) => sha256Base64(String(v)));
    const meta = Object.assign({}, result.meta || {});
    meta.origin = origin;
    meta.stack = stack;
    // real browsers need a few ms to run the challenge; duration '0' looks synthetic
    meta.duration = String(Math.max(Date.now() - started, 3 + Math.floor(Math.random() * 30)));

    const out = {};
    for (const k of Object.keys(result)) {
      if (k !== 'client_hashes' && k !== 'meta') out[k] = result[k];
    }
    out.client_hashes = hashed;
    out.meta = meta;
    payload = JSON.stringify(out);
  } catch (e) {
    execError = e;
    payload = jsCode + '::' + (e && e.message ? e.message : String(e)) + '::' + stack + '::' + origin;
  }
  return { token: btoaUtf8(payload), fallback: execError !== null };
}

// ----------------------------------------------------------------------------
// HTTP header builders
// ----------------------------------------------------------------------------
function baseHeaders() {
  return {
    'accept-language': 'en-US,en;q=0.9',
    'content-type': 'application/json',
    'origin': ORIGIN,
    'referer': ORIGIN + '/',
    'sec-ch-ua': '"Google Chrome";v="' + CHROME_MAJOR + '", "Chromium";v="' + CHROME_MAJOR + '", "Not)A;Brand";v="24"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'user-agent': UA,
    'cache-control': 'no-store',
    'cookie': 'dcm=3',
  };
}

// ----------------------------------------------------------------------------
// HTTP/2 transport (Dec 2026). duck.ai's botnet check (418 ERR_BN_LIMIT, body
// {"type":"ERR_BN_LIMIT"}) now rejects HTTP/1.1 requests even with a perfectly
// solved challenge token — verified live: same token -> 418 over node fetch
// (H1), HTTP 200 over node:http2. The real frontend always speaks HTTP/2.
// All duck.ai traffic goes through node:http2 with a persistent session.
// Falls back to global fetch when node:http2 is unavailable (edge runtimes)
// or when DUCKAI_NO_H2=1. Custom fetchFn callers (tests, adapters) unaffected.
// ----------------------------------------------------------------------------
let h2mod = null;
let h2modChecked = false;
let h2session = null;

// Transport fallback for runtimes without node:http2 and without a global
// fetch (e.g. the Telegram Serverless V8 isolate, where only sdk.fetch exists).
// Entry modules inject their platform fetch via setFallbackFetch().
let fallbackFetch = null;
export function setFallbackFetch(fn) { fallbackFetch = fn || null; }
function baseTransport() {
  if (fallbackFetch) return fallbackFetch;
  if (typeof fetch === 'function') return fetch;
  return null;
}

function h2Disabled() {
  try { return String((globalThis.process && globalThis.process.env && globalThis.process.env.DUCKAI_NO_H2) || '') === '1'; }
  catch (e) { return false; }
}

async function getH2mod() {
  if (h2modChecked) return h2mod;
  h2modChecked = true;
  try { h2mod = await import('node:http2'); } catch (e) { h2mod = null; }
  return h2mod;
}

async function getH2session(h2) {
  if (h2session && !h2session.closed && !h2session.destroyed) return h2session;
  h2session = h2.connect(ORIGIN);
  h2session.on('error', () => { try { h2session.close(); } catch (e) {} });
  // do not let a dead network hang the session forever
  h2session.setTimeout(15000, () => { try { h2session.close(); } catch (e) {} });
  return h2session;
}

function dropH2session() {
  try { if (h2session) h2session.close(); } catch (e) {}
  h2session = null;
}

async function duckaiFetch(url, opts = {}) {
  const u = String(url);
  const base = baseTransport();
  if (!base) throw new Error('duckai: no transport (no node:http2 and no fetch registered)');
  if (h2Disabled() || !u.startsWith(ORIGIN)) return base(u, opts);
  const h2 = await getH2mod();
  if (!h2) return base(u, opts);

  let req;
  try {
    const session = await getH2session(h2);
    const target = new URL(u);
    const h2headers = {
      ':method': opts.method || 'GET',
      ':path': target.pathname + (target.search || ''),
      ':scheme': 'https',
      ':authority': target.host,
    };
    for (const [k, v] of Object.entries(opts.headers || {})) {
      const name = String(k).toLowerCase();
      if (name === 'host' || name === 'connection' || name === 'content-length') continue;
      h2headers[name] = String(v);
    }
    req = session.request(h2headers);
    if (opts.signal) {
      if (opts.signal.aborted) { try { req.close(8); } catch (e) {} throw abortError(); }
      opts.signal.addEventListener('abort', () => { try { req.close(8); } catch (e) {} }, { once: true });
    }
    if (opts.body != null) req.end(opts.body); else req.end();
  } catch (e) {
    dropH2session();
    return base(u, opts);
  }

  // minimal fetch-like response over the h2 stream
  let status = 0;
  const respHeaders = {};
  const headWaiter = new Promise((resolve) => {
    req.on('response', (h) => {
      status = h[':status'];
      for (const [k, v] of Object.entries(h)) {
        if (k.startsWith(':')) continue;
        respHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      resolve();
    });
  });

  const queue = [];
  let waiter = null;
  let streamEnded = false;
  let streamErr = null;
  req.on('data', (c) => {
    const u8 = c instanceof Uint8Array ? c : new Uint8Array(c);
    if (waiter) { const w = waiter; waiter = null; w({ value: u8, done: false }); }
    else queue.push(u8);
  });
  const finishStream = (e) => {
    streamEnded = true;
    if (e) streamErr = e;
    if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }); }
  };
  req.on('end', () => finishStream(null));
  req.on('error', (e) => { dropH2session(); finishStream(abortLike(e)); });
  req.on('close', () => { if (!streamEnded) finishStream(null); });

  function abortLike(e) {
    const err = e instanceof Error ? e : new Error(String(e || 'h2 stream error'));
    if (!err.name || err.name === 'Error') { err.name = 'AbortError'; }
    return err;
  }
  function abortError() {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
  }

  const nextChunk = () => new Promise((resolve, reject) => {
    if (queue.length) return resolve({ value: queue.shift(), done: false });
    if (streamErr) return reject(streamErr);
    if (streamEnded) return resolve({ value: undefined, done: true });
    waiter = resolve;
  });

  const body = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const { value, done } = await nextChunk();
        if (done) return;
        yield value;
      }
    },
    async text() {
      const out = [];
      for (;;) {
        const { value, done } = await nextChunk();
        if (done) break;
        out.push(Buffer.from(value));
      }
      return Buffer.concat(out).toString('utf8');
    },
    async json() { return JSON.parse(await body.text()); },
  };
  // lazy ReadableStream view for callers that use res.body.getReader()
  Object.defineProperty(body, 'readableStream', {
    get() {
      return new ReadableStream({
        async pull(controller) {
          try {
            const { value, done } = await nextChunk();
            if (done) controller.close(); else controller.enqueue(value);
          } catch (e) { controller.error(e); }
        },
      });
    },
  });

  try {
    await Promise.race([headWaiter, new Promise((resolve, reject) => setTimeout(() => {
      if (!status) { // no response head in 20s — transport is dead, retry over fetch
        try { req.close(8); } catch (e) {}
        reject(new Error('h2 response timeout'));
      } else resolve();
    }, 20000))]);
  } catch (e) {
    dropH2session();
    return base(u, opts);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get(n) { const v = respHeaders[String(n).toLowerCase()]; return v === undefined ? null : v; } },
    body,
    text: body.text,
    json: body.json,
  };
}

// ----------------------------------------------------------------------------
// Token + frontend-metadata caches (L1 per-fetchFn, L2 optional store)
// ----------------------------------------------------------------------------
const TOKEN_TTL_MS = 9 * 60 * 1000;
const FE_TTL_MS = 25 * 60 * 1000;

const DEFAULT_FETCH_KEY = {};
let tokenCaches = new WeakMap();
let feMetaCaches = new WeakMap();
const inflightTokens = new WeakMap();
const inflightFeMetas = new WeakMap();

const cacheKey = (fetchFn) => (typeof fetchFn === 'function' ? fetchFn : DEFAULT_FETCH_KEY);

export function resetToken(fetchFn) {
  if (fetchFn !== undefined) tokenCaches.delete(cacheKey(fetchFn));
  else tokenCaches = new WeakMap();
}
export function resetFeVersion(fetchFn) {
  if (fetchFn !== undefined) feMetaCaches.delete(cacheKey(fetchFn));
  else feMetaCaches = new WeakMap();
}

function sleep(ms) {
  return new Promise((resolve) => {
    if (typeof setTimeout === 'function') setTimeout(resolve, ms);
    else resolve(); // no timers in this environment — proceed immediately
  });
}

// Retry-After may be delta-seconds or an HTTP date; normalised to seconds.
export function parseRetryAfter(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const t = Date.parse(v);
  if (!Number.isNaN(t)) return Math.max(0, Math.ceil((t - Date.now()) / 1000));
  return null;
}

// A 429 from duck.ai is an IP rate limit / lockout, not a bad token: looping on
// it only extends the lockout and delays the error the caller needs in order to
// retry somewhere else. Fail fast unless DUCKAI_RETRY_429=1 restores the loop.
const RETRY_429 = String(
  (globalThis.process && globalThis.process.env && globalThis.process.env.DUCKAI_RETRY_429) || ''
) === '1';

async function fromStore(store, key, ttlMs) {
  if (!store) return null;
  try {
    const raw = await store.get(key);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !obj.v || !obj.ts || Date.now() - obj.ts > ttlMs) return null;
    return { value: obj.v, ts: obj.ts };
  } catch (e) { return null; }
}

async function toStore(store, key, value, ts = Date.now()) {
  if (!store) return;
  try { await store.set(key, JSON.stringify({ v: value, ts })); } catch (e) {}
}

export async function clearStoredToken(store, fetchFn) {
  resetToken(fetchFn);
  if (!store) return;
  try { await store.set('duckai_token', null); } catch (e) {}
}

const ENTRY_RE = /(?:https:\/\/duck\.ai)?\/dist\/duckai-dist\/entry\.duckai\.[a-z0-9]+\.js/i;
function stackFromEntryUrl(url) {
  const u = url.startsWith('http') ? url : 'https://duck.ai' + url;
  return 'Error\nat c (' + u + ':2:2148124)\nat async ' + u + ':2:1772632';
}

export async function getFeMeta(fetchFn, opts = {}) {
  const f = fetchFn || duckaiFetch;
  const key = cacheKey(fetchFn);
  const store = opts.store || null;
  const log = opts.logger || console;

  const l1 = feMetaCaches.get(key);
  if (l1 && Date.now() - l1.ts < FE_TTL_MS) return l1.value;

  const stored = await fromStore(store, 'duckai_fe_meta', FE_TTL_MS);
  if (stored) {
    feMetaCaches.set(key, stored);
    return stored.value;
  }

  const inflight = inflightFeMetas.get(key);
  if (inflight) return inflight;

  const job = (async () => {
    const headers = Object.assign({}, baseHeaders(), { accept: 'text/html' });
    let html;
    try {
      const res = await f('https://duck.ai/', { method: 'GET', headers });
      if (!res.ok) {
        const err = new Error('fe-version: HTTP ' + res.status);
        err.status = res.status;
        const ra = parseRetryAfter(res.headers.get('retry-after'));
        if (ra != null) err.retryAfter = ra;
        throw err;
      }
      html = await res.text();
    } catch (e) {
      // fe meta fetch failed (network drop / rate limit) — fall back to the
      // last stored meta regardless of TTL: a stale stack beats a hard fail.
      const stale = await fromStore(store, 'duckai_fe_meta', Number.MAX_SAFE_INTEGER);
      if (stale) {
        if (log && log.warn) log.warn('[duckai] fe meta fetch failed, using stale (' + (e && e.message ? e.message : e) + ')');
        return stale.value;
      }
      throw e;
    }
    const t = html.match(/data-version-tag="([^"]+)"/);
    const s = html.match(/data-version-sha="([^"]+)"/);
    if (!t || !s) throw new Error('fe-version: metadata not found');

    const feVersion = t[1] + '-' + s[1];
    let stack = STACK;
    const entry = html.match(ENTRY_RE);
    if (entry) stack = stackFromEntryUrl(entry[0]);
    // Dec 2026 v5: stack offsets are bundle-specific — duck.ai redeploys the
    // bundle every few hours and the backend verifies meta.stack against the
    // LIVE bundle. Download it (rare, cached with fe meta) and locate the two
    // call sites: `stack:<id>(new Error)` (frame 1) and the
    // `new Error("jsa_evaluation_timeout")` await site (frame 2).
    if (entry) {
      try {
        const bundleUrl = entry[0].startsWith('http') ? entry[0] : 'https://duck.ai' + entry[0];
        const bRes = await f(bundleUrl, { method: 'GET', headers });
        if (bRes.ok) {
          const js = await bRes.text();
          const line2 = js.split('\n')[1] || '';
          const c1m = line2.match(/stack:([A-Za-z_$][\w$]*)\(new Error\)/);
          const c2i = line2.indexOf('new Error("jsa_evaluation_timeout")');
          if (c1m && c2i >= 0) {
            const c1 = c1m.index + 1 + 6 + c1m[1].length + 5;
            const c2 = c2i + 1 + 50;
            stack = 'Error\nat c (' + bundleUrl + ':2:' + c1 + ')\nat async ' + bundleUrl + ':2:' + c2;
          }
        }
      } catch (e) { /* fall back to the entry-URL stack */ }
    }
    const value = { feVersion, stack, entry: entry ? entry[0] : null };

    const ts = Date.now();
    feMetaCaches.set(key, { value, ts });
    await toStore(store, 'duckai_fe_meta', value, ts);
    if (log && log.log) log.log('[duckai] fe meta refreshed: ' + feVersion + (value.entry ? ' (' + value.entry.slice(-40) + ')' : ''));
    return value;
  })();
  inflightFeMetas.set(key, job);
  try {
    return await job;
  } finally {
    inflightFeMetas.delete(key);
  }
}

export async function getFeVersion(fetchFn, opts = {}) {
  const meta = await getFeMeta(fetchFn, opts);
  return meta.feVersion;
}

export async function getToken(fetchFn, opts = {}) {
  const f = fetchFn || duckaiFetch;
  const key = cacheKey(fetchFn);
  const store = opts.store || null;
  const log = opts.logger || console;

  const l1 = tokenCaches.get(key);
  if (l1 && Date.now() - l1.ts < TOKEN_TTL_MS) return l1.value;

  const stored = await fromStore(store, 'duckai_token', TOKEN_TTL_MS);
  if (stored) {
    tokenCaches.set(key, stored);
    return stored.value;
  }

  // One /duckchat/v1/status hit per burst, not N: /duo fires two chats in
  // parallel, api.js serves whoever calls it — without this the 429 window
  // burns on the first burst of cold requests.
  const inflight = inflightTokens.get(key);
  if (inflight) return inflight;

  const job = (async () => {
    const headers = Object.assign({}, baseHeaders(), { accept: '*/*', 'x-vqd-accept': '1' });
    const res = await f(ORIGIN + '/duckchat/v1/status', { method: 'GET', headers });
    const challenge = res.headers.get('x-vqd-hash-1');
    if (!challenge) {
      const err = new Error('status: no x-vqd-hash-1 header (HTTP ' + res.status + ')');
      err.status = res.status;
      const ra = parseRetryAfter(res.headers.get('retry-after'));
      if (ra != null) err.retryAfter = ra;
      throw err;
    }
    const { token, fallback } = await solveChallenge(challenge, { ua: UA, stack: opts.stack || STACK });
    if (log && log.log) log.log('[duckai] challenge solved, fallback=' + fallback);
    const ts = Date.now();
    tokenCaches.set(key, { value: token, ts });
    await toStore(store, 'duckai_token', token, ts);
    return token;
  })();
  inflightTokens.set(key, job);
  try {
    return await job;
  } finally {
    inflightTokens.delete(key);
  }
}

// ----------------------------------------------------------------------------
// Models
// ----------------------------------------------------------------------------
export async function getModels(fetchFn) {
  const f = fetchFn || duckaiFetch;
  const headers = Object.assign({}, baseHeaders(), { accept: 'application/json' });
  const res = await f(ORIGIN + '/duckchat/v1/models', { method: 'GET', headers });
  if (!res.ok) throw new Error('models: HTTP ' + res.status);
  const data = await res.json();
  return (data.models || []).map((m) => ({
    id: m.id,
    name: m.name || m.id,
    provider: m.provider,
    free: m.entityHasAccess === true,
    image: m.supportsImageUpload === true,
    efforts: m.supportedReasoningEffort || [],
  }));
}

// ----------------------------------------------------------------------------
// RSA public key for durableStream (cached in-process with TTL; fallback JWK
// used when crypto.subtle is unavailable).
// ----------------------------------------------------------------------------
const FALLBACK_JWK = {kty:"RSA",alg:"RSA-OAEP-256",e:"AQAB",n:"sC3nTTARmuTwcvF0Qu1cpYs65QvNyuIeLySJ0AKaGKB-4B9gVyZC0FO45VeDx8GzYR9mJ_vLCX_B8xusFA3fmQ98LYo1XsJbpLaGky0l5BVE1cfIhMYkm209a2v5R6CVZddrdzdBzRaLGAa1cwhA4RlArEa_Gp61CA61dbIpaKhwAHjejU5ijIrjxnPNriqhcs0AvUtAJVOCqLjn5MGi7Fpy_oD3w3-E36PgMFZGItqxUq3woG7bhqs7bf1K-vthYYFB8WVf3yZ0JxdJrYCdiwzaMve7pk1HehNGsnRKHvUI0hvF3O7q3HNe7WCnoxEpBG3O5HJgHOLanyakdunTow",use:"enc",ext:true,key_ops:["encrypt"]};
const JWK_TTL_MS = 10 * 60 * 1000;
let cachedJwk = null;

async function makeDurableStream() {
  let jwk = cachedJwk && (Date.now() - cachedJwk.ts < JWK_TTL_MS) ? cachedJwk.jwk : null;
  if (!jwk) {
    try {
      if (typeof crypto !== 'undefined' && crypto.subtle) {
        const kp = await crypto.subtle.generateKey(
          { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
          true, ['encrypt', 'decrypt']);
        const k = await crypto.subtle.exportKey('jwk', kp.publicKey);
        jwk = { kty: k.kty, alg: 'RSA-OAEP-256', e: k.e, n: k.n, use: 'enc', ext: true, key_ops: ['encrypt'] };
        cachedJwk = { jwk, ts: Date.now() };
      }
    } catch (e) { /* fall through */ }
  }
  if (!jwk) jwk = FALLBACK_JWK;
  return { messageId: uuidv4(), conversationId: uuidv4(), publicKey: jwk };
}

// ----------------------------------------------------------------------------
// Chat (SSE). onDelta(textChunk) is called as tokens arrive.
// stats (optional) — { bump(field, n?) } — feeds bot metrics: solves,
// fallbacks, 418/429 hits, retries, successes.
// ----------------------------------------------------------------------------
export async function chat({ model, messages, effort = 'none', webSearch = false, image = false, fetchFn, signal, onDelta, onImageEvent, store, seedCache, maxRetries = 3, stats, logger, retry429 = false }) {
  const f = fetchFn || duckaiFetch;
  const log = logger || console;
  const bump = (k, n) => { try { if (stats && stats.bump) stats.bump(k, n); } catch (e) {} };
  const allowRetry429 = retry429 || RETRY_429;
  if (!store && seedCache && typeof seedCache === 'object') {
    const mem = Object.assign({}, seedCache);
    store = {
      get: async (k) => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
      set: async (k, v) => {
        if (v == null) delete mem[k];
        else mem[k] = v;
        try {
          await f('https://duckwatch.local/__store__', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ k, v: v == null ? null : v }),
          });
        } catch (e) {}
      },
    };
  }

  const body = {
    model,
    metadata: {
      toolChoice: {
        GenerateImage: !!image, WebSearch: !!webSearch, NewsSearch: false,
        VideosSearch: false, LocalSearch: false, WeatherForecast: false,
      },
    },
    messages: messages.map((m) => ({
      role: m.role,
      // user content as typed-parts array (current duck.ai shape, matches the
      // real frontend); other roles stay plain strings
      content: m.role === 'user' && typeof m.content === 'string'
        ? [{ type: 'text', text: m.content }]
        : m.content,
    })),
    canUseTools: true,
    reasoningEffort: effort || 'none',
    canUseApproxLocation: null,
    canDelegateImageGeneration: image ? true : null,
    replySuggestionsVersion: 1,
    canShowGreeting: false,
    durableStream: await makeDurableStream(),
  };

  let droppedHistory = false;
  let lastErr = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal && signal.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }

    let stack = STACK;
    let feVersion = '';
    try {
      const meta = await getFeMeta(fetchFn, { store, logger: log });
      feVersion = meta.feVersion;
      stack = meta.stack || STACK;
    } catch (e) {
      const gst = e && e.status;
      if (gst === 451 || (!allowRetry429 && (gst === 429 || /HTTP 429/.test(String((e && e.message) || e))))) {
        lastErr = e;
        break;
      }
      /* fall back to the built-in stack */
    }

    let token;
    try {
      token = await getToken(fetchFn, { store, stack, logger: log });
      bump('duck_token_reused');
    } catch (e) {
      lastErr = e;
      bump('duck_status_err');
      if (log && log.warn) log.warn('[duckai] status/token failed (attempt ' + (attempt + 1) + '): ' + (e && e.message ? e.message : e));
      const st = e && e.status;
      const noRetry = st === 401 || st === 403 || st === 404 || st === 451
        || (!allowRetry429 && (st === 429 || /HTTP 429/.test(String((e && e.message) || e))));
      if (noRetry) break;
      if (attempt < maxRetries) await sleep(700 * (attempt + 1));
      continue;
    }

    if (signal && signal.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }

    const headers = Object.assign({}, baseHeaders(), {
      accept: 'text/event-stream',
      priority: 'u=1, i',
      'x-ddg-journey-id': randomHex(16),
      'x-fe-signals': createFESignals(),
      'x-vqd-hash-1': token,
      // Consent-era headers (Dec 2026 protocol, verified on a captured real
      // frontend chat request). Without them duck.ai answers 418 ERR_CHALLENGE
      // even to a perfectly solved token over HTTP/2.
      'x-duckai-response-id': uuidv4(),
      'x-duckai-continuation': 'resubmit-context',
      'x-duckai-tool-approval': 'web-search',
      'x-duckai-consent-purposes': 'user-location,image-generation,web-search',
    });
    if (feVersion) headers['x-fe-version'] = feVersion;

    let res;
    try {
      res = await f(ORIGIN + '/duckchat/v1/chat', {
        method: 'POST', headers, body: JSON.stringify(body), signal,
      });
    } catch (e) {
      if ((signal && signal.aborted) || (e && e.name === 'AbortError')) throw e;
      lastErr = e;
      bump('duck_net_err');
      resetToken(fetchFn);
      continue;
    }

    if (res.status === 418 || res.status === 429) {
      bump(res.status === 418 ? 'duck_418' : 'duck_429');
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      let errBody = '';
      try { errBody = String(await res.text()).slice(0, 160); } catch (e) {}
      lastErr = new Error(
        'HTTP ' + res.status +
        (res.status === 418 ? ' (challenge rejected)' : ' (rate limit / lockout)') +
        (retryAfter != null ? ', retry after ' + retryAfter + 's' : '') +
        ', attempt ' + (attempt + 1) +
        (errBody ? ' | ' + errBody : '')
      );
      lastErr.status = res.status;
      if (retryAfter != null) lastErr.retryAfter = retryAfter;

      if (res.status === 429 && !allowRetry429) {
        if (log && log.warn) {
          log.warn('[duckai] HTTP 429 on chat — failing fast (attempt ' + (attempt + 1) + ')' +
            (retryAfter != null ? ', retry-after ' + retryAfter + 's' : ''));
        }
        break;
      }

      if (log && log.warn) {
        log.warn('[duckai] HTTP ' + res.status + ' on chat, refreshing token (attempt ' + (attempt + 1) + ')' +
          (retryAfter != null ? ', retry-after ' + retryAfter + 's' : ''));
      }
      await clearStoredToken(store, fetchFn);
      if (attempt < maxRetries) await sleep(500 * (attempt + 1));
      continue;
    }
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch (e) {}
      bump('duck_http_' + res.status);
      // Try extracting a compact human-readable error message from JSON body
      let shortDetail = detail;
      if (detail && detail.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(detail);
          const msg = (typeof parsed.error === 'string' ? parsed.error : (parsed.error && parsed.error.message))
            || parsed.type || parsed.message || '';
          if (msg) shortDetail = String(msg).slice(0, 180);
        } catch (e) {}
      }
      // 400 = model rejected the reasoning effort — step it down and retry
      // (medium -> low -> none) before giving up.
      if (res.status === 400 && body.reasoningEffort === 'medium') {
        body.reasoningEffort = 'low';
        bump('duck_effort_downgrade');
        if (log && log.warn) log.warn('[duckai] 400 on medium effort -> retry with low');
        continue;
      }
      if (res.status === 400 && body.reasoningEffort === 'low') {
        body.reasoningEffort = 'none';
        bump('duck_effort_downgrade');
        if (log && log.warn) log.warn('[duckai] 400 on low effort -> retry with none');
        continue;
      }
      // 400 with multi-turn history: drop history once and retry with only the last user message
      if (res.status === 400 && !droppedHistory && body.messages.length > 1) {
        const lastUser = body.messages.slice().reverse().find((m) => m.role === 'user');
        if (lastUser) {
          droppedHistory = true;
          body.messages = [lastUser];
          bump('duck_history_dropped');
          if (log && log.warn) log.warn('[duckai] 400 with history -> retry with last user message only');
          continue;
        }
      }
      const err = new Error('duck.ai chat HTTP ' + res.status + (shortDetail ? ': ' + shortDetail : ''));
      err.status = res.status;
      err.detail = shortDetail;
      throw err;
    }

    bump('duck_chat_ok');
    let full = '';
    let buf = '';
    let imgTitle = '';
    let imgPreview = null;
    let imgFinal = null;
    const decoder = createChunkDecoder();

    const processLine = (rawLine) => {
      const line = rawLine.replace(/\r$/, '');
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trimStart();
      if (!data || data === '[DONE]') return;
      let ev;
      try { ev = JSON.parse(data); } catch (e) { return; }
      if (ev && (ev.action === 'error' || ev.error)) {
        const errMsg = (typeof ev.error === 'string' ? ev.error : (ev.error && ev.error.message))
          || ev.type || ev.message || JSON.stringify(ev).slice(0, 200);
        const err = new Error('duck.ai stream error: ' + errMsg);
        if (ev.status) err.status = ev.status;
        if (ev.type) err.code = ev.type;
        throw err;
      }
      if (ev && typeof ev.message === 'string' && ev.message !== '') {
        full += ev.message;
        if (onDelta) { try { onDelta(ev.message, full); } catch (e) {} }
      }
      // GenerateImage tool progress (role 'ui-component', name 'generate-image').
      // Final shape: data { status:'success', b64Image, width, height, format,
      // generationDurationMs, moderationToken, imageModelDisplayName }.
      if (ev && ev.name === 'generate-image' && ev.data && typeof ev.data === 'object') {
        const d = ev.data;
        if (d.type === 'image-title' && d.title) {
          imgTitle = d.title;
          if (onImageEvent) { try { onImageEvent({ type: 'title', title: d.title }); } catch (e) {} }
        } else if (d.type === 'image-partial' && d.b64Image && !imgFinal) {
          imgPreview = { b64: d.b64Image, width: d.width, height: d.height, format: d.format || 'jpeg' };
          if (onImageEvent) { try { onImageEvent(Object.assign({ type: 'preview' }, imgPreview)); } catch (e) {} }
        } else if (d.status === 'success' && d.b64Image) {
          imgFinal = {
            b64: d.b64Image, width: d.width, height: d.height,
            format: d.format || 'jpeg', model: d.imageModelDisplayName || '',
            ms: d.generationDurationMs || 0, title: imgTitle,
          };
          if (onImageEvent) { try { onImageEvent({ type: 'done', image: imgFinal }); } catch (e) {} }
        }
      }
    };

    for await (const chunk of res.body) {
      buf += decoder.push(chunk);
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        processLine(line);
      }
    }
    buf += decoder.flush();
    if (buf.trim()) processLine(buf);

    if (imgFinal) return { text: full, image: imgFinal };
    if (imgPreview) return { text: full, image: Object.assign({ partial: true, title: imgTitle, model: '' }, imgPreview) };
    if (image) return { text: full, image: null };
    return full;
  }
  throw lastErr || new Error('duck.ai chat failed');
}

export { bytesToB64 as bytesToBase64, b64ToBytes };
