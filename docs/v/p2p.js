// Easy2Link 網頁觀看器：瀏覽器版的 Nostr 連線與加密。
// 和電腦端 agent/src/p2pcrypto.js、agent/src/nostr.js 是同一套格式：
//  - secp256k1 BIP-340 Schnorr 簽章（Nostr 事件）
//  - 分享代碼推導金鑰，ChaCha20 + HMAC-SHA256 加密內容
//  - kind 25871 暫時性事件，信封 {s, n, to, from, t, m}，依序號交付
// 全部在瀏覽器裡執行，分享代碼只放在網址的 # 後面，不會送到任何伺服器。

// 介面語言跟隨系統（瀏覽器）：中文以外顯示英文
const T = (zh, en) => (/^zh/i.test(navigator.language || (navigator.languages || [])[0] || '') ? zh : en);
const enc = new TextEncoder();
const dec = new TextDecoder();
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => Uint8Array.from(h.match(/../g) || [], (x) => parseInt(x, 16));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const b64 = (b) => btoa(String.fromCharCode(...b));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// ---------- secp256k1 ----------
const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n, 1n];
const mod = (a, m = P) => ((a % m) + m) % m;
function powMod(b, e, m = P) {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
function dbl([X, Y, Z]) {
  if (Z === 0n || Y === 0n) return [0n, 1n, 0n];
  const A = mod(X * X), B = mod(Y * Y), C = mod(B * B);
  const D = mod(2n * (mod((X + B) * (X + B)) - A - C)), E = mod(3n * A), F = mod(E * E);
  const X3 = mod(F - 2n * D);
  return [X3, mod(E * (D - X3) - 8n * C), mod(2n * Y * Z)];
}
function add(p1, p2) {
  if (p1[2] === 0n) return p2;
  if (p2[2] === 0n) return p1;
  const [X1, Y1, Z1] = p1, [X2, Y2, Z2] = p2;
  const Z1Z1 = mod(Z1 * Z1), Z2Z2 = mod(Z2 * Z2);
  const U1 = mod(X1 * Z2Z2), U2 = mod(X2 * Z1Z1), S1 = mod(Y1 * Z2 * Z2Z2), S2 = mod(Y2 * Z1 * Z1Z1);
  if (U1 === U2) return S1 === S2 ? dbl(p1) : [0n, 1n, 0n];
  const H = mod(U2 - U1), R = mod(S2 - S1), HH = mod(H * H), HHH = mod(H * HH), V = mod(U1 * HH);
  const X3 = mod(R * R - HHH - 2n * V);
  return [X3, mod(R * (V - X3) - S1 * HHH), mod(H * Z1 * Z2)];
}
function mul(k, pt = G) {
  let r = [0n, 1n, 0n];
  for (let i = BigInt(k.toString(2).length - 1); i >= 0n; i--) { r = dbl(r); if ((k >> i) & 1n) r = add(r, pt); }
  return r;
}
function affine([X, Y, Z]) {
  const zi = powMod(Z, P - 2n), zi2 = mod(zi * zi);
  return [mod(X * zi2), mod(Y * zi2 * zi)];
}
const toBig = (b) => BigInt('0x' + (hex(b) || '0'));
const to32 = (n) => unhex(n.toString(16).padStart(64, '0'));
const sha256 = async (...parts) => new Uint8Array(await crypto.subtle.digest('SHA-256', concat(...parts)));
async function taggedHash(tag, ...parts) {
  const t = await sha256(enc.encode(tag));
  return sha256(t, t, ...parts);
}

function newPrivateKey() {
  for (;;) { const d = toBig(rand(32)); if (d > 0n && d < N) return hex(to32(d)); }
}
const publicKey = (privHex) => hex(to32(affine(mul(toBig(unhex(privHex))))[0]));

async function schnorrSign(msg, privHex) {
  let d = toBig(unhex(privHex));
  const [px, py] = affine(mul(d));
  if (py & 1n) d = N - d;
  const auxH = await taggedHash('BIP0340/aux', rand(32));
  const t = to32(d).map((b, i) => b ^ auxH[i]);
  const k0 = mod(toBig(await taggedHash('BIP0340/nonce', t, to32(px), msg)), N);
  const [rx, ry] = affine(mul(k0));
  const k = ry & 1n ? N - k0 : k0;
  const e = mod(toBig(await taggedHash('BIP0340/challenge', to32(rx), to32(px), msg)), N);
  return concat(to32(rx), to32(mod(k + e * d, N)));
}

async function signEvent({ kind, tags, content }, privHex, pubHex) {
  const ev = { pubkey: pubHex, created_at: Math.floor(Date.now() / 1000), kind, tags, content };
  ev.id = hex(await sha256(enc.encode(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))));
  ev.sig = hex(await schnorrSign(unhex(ev.id), privHex));
  return ev;
}

// ---------- 分享代碼 → 金鑰；ChaCha20 + HMAC-SHA256 ----------
async function hmacKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
const hmac = async (key, ...parts) => new Uint8Array(await crypto.subtle.sign('HMAC', key, concat(...parts)));

export async function deriveKeys(secret) {
  const s = await hmacKey(enc.encode(String(secret)));
  return {
    kid: hex((await hmac(s, enc.encode('emuremote/kid'))).subarray(0, 8)),
    enc: await hmac(s, enc.encode('emuremote/enc')),
    mac: await hmacKey(await hmac(s, enc.encode('emuremote/mac'))),
  };
}

function chacha20(key, nonce, data) {
  // RFC 8439，區塊計數器從 0 開始（和 OpenSSL 的 chacha20 一樣）
  const k = new Uint32Array(8), n = new Uint32Array(3);
  const kv = new DataView(key.buffer, key.byteOffset, 32), nv = new DataView(nonce.buffer, nonce.byteOffset, 12);
  for (let i = 0; i < 8; i++) k[i] = kv.getUint32(i * 4, true);
  for (let i = 0; i < 3; i++) n[i] = nv.getUint32(i * 4, true);
  const out = new Uint8Array(data.length);
  const st = new Uint32Array(16), x = new Uint32Array(16), ks = new Uint8Array(64);
  const ksv = new DataView(ks.buffer);
  const rotl = (v, c) => (v << c) | (v >>> (32 - c));
  const qr = (a, b, c, d) => {
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 16);
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 8);
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let blk = 0, off = 0; off < data.length; blk++, off += 64) {
    st.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574, ...k, blk, ...n]);
    x.set(st);
    for (let i = 0; i < 10; i++) {
      qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
      qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) ksv.setUint32(i * 4, (x[i] + st[i]) >>> 0, true);
    for (let i = 0; i < 64 && off + i < data.length; i++) out[off + i] = data[off + i] ^ ks[i];
  }
  return out;
}

export async function seal(keys, plaintext) {
  const nonce = rand(12);
  const ct = chacha20(keys.enc, nonce, enc.encode(plaintext));
  const tag = await hmac(keys.mac, nonce, ct);
  return b64(concat(Uint8Array.of(1), nonce, ct, tag));
}

export async function open(keys, payload) {
  let b;
  try { b = unb64(String(payload)); } catch { return null; }
  if (b.length < 1 + 12 + 32 || b[0] !== 1) return null;
  const nonce = b.subarray(1, 13), ct = b.subarray(13, b.length - 32), tag = b.subarray(b.length - 32);
  const want = await hmac(keys.mac, nonce, ct);
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= want[i] ^ tag[i];
  if (diff) return null;
  return dec.decode(chacha20(keys.enc, nonce, ct));
}

// ---------- Nostr 連線 ----------
export const KIND = 25871;
export const DEFAULT_RELAYS = [
  'wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom', 'wss://relay.snort.social',
  'wss://offchain.pub', 'wss://relay.nostr.net', 'wss://relay.damus.io',
];
const tagOf = (ev, name) => ev.tags?.find((t) => t[0] === name)?.[1];

/**
 * 經由 Nostr 連到一台電腦，用法像 WebSocket：
 *   const c = new NostrConn({ target, secret }); c.onmessage = (m) => …; c.onclose = (code) => …;
 *   await c.ready(); c.send({ type: 'hello' });
 */
export class NostrConn {
  constructor({ target, secret, relays = DEFAULT_RELAYS }) {
    this.target = target;
    this.secret = secret;
    this.urls = relays;
    this.priv = newPrivateKey(); // 每次開網頁都用一把新的臨時身分
    this.pub = publicKey(this.priv);
    this.sid = Math.random().toString(36).slice(2) + Date.now().toString(36);
    this.outSeq = 0;
    this.inSeq = 0;
    this.pending = new Map();
    this.seen = new Set();
    this.sockets = [];
    this.closed = false;
    this.onmessage = () => {};
    this.onclose = () => {};
    this.onstatus = () => {};
  }

  /** 連上至少一個中繼站就回傳；全部失敗時丟出錯誤。 */
  async ready() {
    this.keys = await deriveKeys(this.secret);
    return new Promise((resolve, reject) => {
      let failed = 0;
      for (const url of this.urls) {
        let ws;
        try { ws = new WebSocket(url); } catch { if (++failed === this.urls.length) reject(new Error(T('連不到任何中繼站', "Can't reach any relay"))); continue; }
        const timer = setTimeout(() => ws.close(), 8000);
        ws.onopen = () => {
          clearTimeout(timer);
          ws.ok = true;
          ws.send(JSON.stringify(['REQ', 'e2l', { kinds: [KIND], '#p': [this.pub], since: Math.floor(Date.now() / 1000) - 60 }]));
          this.onstatus(this.status());
          resolve();
        };
        ws.onmessage = (e) => {
          let m;
          try { m = JSON.parse(e.data); } catch { return; }
          if (m[0] === 'EVENT' && m[2]) this._incoming(m[2]);
        };
        ws.onclose = () => {
          clearTimeout(timer);
          const was = ws.ok;
          ws.ok = false;
          if (was) this.onstatus(this.status());
          else if (++failed === this.urls.length) reject(new Error(T('連不到任何中繼站（這個網路可能擋住了 WebSocket）', "Can't reach any relay (this network may be blocking WebSocket)")));
        };
        this.sockets.push(ws);
      }
    });
  }

  status() {
    return { ok: this.sockets.filter((w) => w.ok).length, total: this.urls.length };
  }

  async send(m) {
    if (this.closed) return;
    const env = { s: this.sid, n: this.outSeq++, to: this.target, from: this.pub, t: Date.now(), m };
    const ev = await signEvent(
      { kind: KIND, tags: [['p', this.target], ['k', this.keys.kid], ['s', this.sid]], content: await seal(this.keys, JSON.stringify(env)) },
      this.priv,
      this.pub,
    );
    const msg = JSON.stringify(['EVENT', ev]);
    for (const ws of this.sockets) if (ws.ok) ws.send(msg);
  }

  async _incoming(ev) {
    if (!ev.id || this.seen.has(ev.id)) return;
    this.seen.add(ev.id);
    if (ev.pubkey !== this.target || tagOf(ev, 's') !== this.sid) return;
    if (tagOf(ev, 'k') === '-') {
      let e = {};
      try { e = JSON.parse(ev.content); } catch {}
      this.close(e.err || 4001);
      return;
    }
    // 內容用分享代碼做了 HMAC 驗證，解得開就代表是那台電腦送的
    const text = await open(this.keys, ev.content);
    if (!text) return;
    let env;
    try { env = JSON.parse(text); } catch { return; }
    if (env.to !== this.pub || env.from !== this.target) return;
    this._deliver(env.n, env.m);
  }

  // 依序號交付（同一則訊息可能從不同中繼站、以不同順序收到）
  _deliver(n, m) {
    if (typeof n !== 'number') return this.onmessage(m);
    if (n < this.inSeq) return;
    this.pending.set(n, m);
    this._flush();
    if (this.pending.size && !this.gapTimer) {
      this.gapTimer = setTimeout(() => {
        this.gapTimer = null;
        this.inSeq = Math.min(...this.pending.keys());
        this._flush();
      }, 1500);
    }
  }

  _flush() {
    while (this.pending.has(this.inSeq)) {
      const m = this.pending.get(this.inSeq);
      this.pending.delete(this.inSeq);
      this.inSeq++;
      this.onmessage(m);
    }
    if (!this.pending.size && this.gapTimer) { clearTimeout(this.gapTimer); this.gapTimer = null; }
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.gapTimer);
    for (const ws of this.sockets) try { ws.close(); } catch {}
    this.onclose(code);
  }
}
