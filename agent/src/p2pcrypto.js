// 點對點連線用的密碼學：
//  - secp256k1 BIP-340 Schnorr 簽章（Nostr 事件需要）
//  - 用群組密鑰／分享代碼加密訊息：ChaCha20 + HMAC-SHA256（先加密再驗證，與 NIP-44 相同的組合）
// 只用 Node 內建的 crypto，不需要額外套件。手機端 app/lib/p2pcrypto.dart 是同一份演算法。
import { createCipheriv, createECDH, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const P = 2n ** 256n - 2n ** 32n - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
  1n,
];

const mod = (a, m = P) => ((a % m) + m) % m;

function powMod(b, e, m = P) {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

// Jacobian 座標，Z = 0 代表無窮遠點
function dbl([X, Y, Z]) {
  if (Z === 0n || Y === 0n) return [0n, 1n, 0n];
  const A = mod(X * X);
  const B = mod(Y * Y);
  const C = mod(B * B);
  const D = mod(2n * (mod((X + B) * (X + B)) - A - C));
  const E = mod(3n * A);
  const F = mod(E * E);
  const X3 = mod(F - 2n * D);
  const Y3 = mod(E * (D - X3) - 8n * C);
  const Z3 = mod(2n * Y * Z);
  return [X3, Y3, Z3];
}

function add(p1, p2) {
  if (p1[2] === 0n) return p2;
  if (p2[2] === 0n) return p1;
  const [X1, Y1, Z1] = p1;
  const [X2, Y2, Z2] = p2;
  const Z1Z1 = mod(Z1 * Z1);
  const Z2Z2 = mod(Z2 * Z2);
  const U1 = mod(X1 * Z2Z2);
  const U2 = mod(X2 * Z1Z1);
  const S1 = mod(Y1 * Z2 * Z2Z2);
  const S2 = mod(Y2 * Z1 * Z1Z1);
  if (U1 === U2) return S1 === S2 ? dbl(p1) : [0n, 1n, 0n];
  const H = mod(U2 - U1);
  const R = mod(S2 - S1);
  const HH = mod(H * H);
  const HHH = mod(H * HH);
  const V = mod(U1 * HH);
  const X3 = mod(R * R - HHH - 2n * V);
  const Y3 = mod(R * (V - X3) - S1 * HHH);
  const Z3 = mod(H * Z1 * Z2);
  return [X3, Y3, Z3];
}

function mul(k, pt = G) {
  let r = [0n, 1n, 0n];
  for (let i = BigInt(k.toString(2).length - 1); i >= 0n; i--) {
    r = dbl(r);
    if ((k >> i) & 1n) r = add(r, pt);
  }
  return r;
}

function affine([X, Y, Z]) {
  if (Z === 0n) return null;
  const zi = powMod(Z, P - 2n);
  const zi2 = mod(zi * zi);
  return [mod(X * zi2), mod(Y * zi2 * zi)];
}

const toBig = (buf) => BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const sha256 = (...parts) => createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest();

function taggedHash(tag, ...parts) {
  const t = sha256(Buffer.from(tag));
  return sha256(t, t, ...parts);
}

/** 產生新的私鑰（32 bytes hex）。 */
export function newPrivateKey() {
  for (;;) {
    const d = toBig(randomBytes(32));
    if (d > 0n && d < N) return to32(d).toString('hex');
  }
}

/** 由一段高熵種子（例如群組密鑰）推導出固定的私鑰。 */
export function privateKeyFromSeed(seed, label) {
  const h = createHmac('sha256', Buffer.from(String(seed), 'utf8')).update(label).digest();
  return to32(mod(toBig(h), N - 1n) + 1n).toString('hex');
}

/**
 * x-only ECDH：我的私鑰 × 對方的 x-only 公鑰，取結果的 x 座標。
 * 對方公鑰的 y 取偶數或奇數，算出來的 x 都一樣，所以雙方會得到相同的值。
 */
export function sharedSecret(privHex, pubHex) {
  if (!/^[0-9a-f]{64}$/.test(pubHex)) throw new Error('公鑰格式錯誤');
  const e = createECDH('secp256k1');
  e.setPrivateKey(Buffer.from(privHex, 'hex'));
  return e.computeSecret(Buffer.concat([Buffer.from([2]), Buffer.from(pubHex, 'hex')])).toString('hex');
}

/** 私鑰對應的 x-only 公鑰（Nostr 的 pubkey，hex）。 */
export function publicKey(privHex) {
  const [x] = affine(mul(toBig(Buffer.from(privHex, 'hex'))));
  return to32(x).toString('hex');
}

/** BIP-340 簽章。msg 為 32 bytes。 */
export function schnorrSign(msg, privHex, aux = randomBytes(32)) {
  let d = toBig(Buffer.from(privHex, 'hex'));
  if (d <= 0n || d >= N) throw new Error('私鑰不正確');
  const [px, py] = affine(mul(d));
  if (py & 1n) d = N - d;
  const t = Buffer.from(to32(d).map((b, i) => b ^ taggedHash('BIP0340/aux', aux)[i]));
  const k0 = mod(toBig(taggedHash('BIP0340/nonce', t, to32(px), msg)), N);
  if (k0 === 0n) throw new Error('nonce 為 0');
  const [rx, ry] = affine(mul(k0));
  const k = ry & 1n ? N - k0 : k0;
  const e = mod(toBig(taggedHash('BIP0340/challenge', to32(rx), to32(px), msg)), N);
  return Buffer.concat([to32(rx), to32(mod(k + e * d, N))]);
}

/** BIP-340 驗章。 */
export function schnorrVerify(msg, pubHex, sig) {
  try {
    sig = Buffer.from(sig);
    const x = toBig(Buffer.from(pubHex, 'hex'));
    if (x >= P) return false;
    const c = mod(x * x * x + 7n);
    let y = powMod(c, (P + 1n) / 4n);
    if (mod(y * y) !== c) return false;
    if (y & 1n) y = P - y;
    const r = toBig(sig.subarray(0, 32));
    const s = toBig(sig.subarray(32, 64));
    if (r >= P || s >= N) return false;
    const e = mod(toBig(taggedHash('BIP0340/challenge', sig.subarray(0, 32), Buffer.from(pubHex, 'hex'), msg)), N);
    const R = affine(add(mul(s), mul(e, [x, P - y, 1n])));
    return !!R && (R[1] & 1n) === 0n && R[0] === r;
  } catch {
    return false;
  }
}

// ---------- Nostr 事件 ----------
export function eventId(ev) {
  return sha256(Buffer.from(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))).toString('hex');
}

export function signEvent({ kind, tags, content, created_at = Math.floor(Date.now() / 1000) }, privHex) {
  const ev = { pubkey: publicKey(privHex), created_at, kind, tags, content };
  ev.id = eventId(ev);
  ev.sig = schnorrSign(Buffer.from(ev.id, 'hex'), privHex).toString('hex');
  return ev;
}

export function verifyEvent(ev) {
  return eventId(ev) === ev.id && schnorrVerify(Buffer.from(ev.id, 'hex'), ev.pubkey, Buffer.from(ev.sig, 'hex'));
}

// ---------- 用共用密鑰加密 ----------
const hmac = (key, ...parts) => {
  const h = createHmac('sha256', key);
  for (const p of parts) h.update(p);
  return h.digest();
};

/** 由群組密鑰或分享代碼推導出：公開的金鑰編號、加密金鑰、驗證金鑰。 */
export function deriveKeys(secret) {
  const s = Buffer.from(String(secret), 'utf8');
  return {
    kid: hmac(s, 'emuremote/kid').subarray(0, 8).toString('hex'),
    enc: hmac(s, 'emuremote/enc'),
    mac: hmac(s, 'emuremote/mac'),
  };
}

function chacha20(key, nonce, data) {
  // OpenSSL 的 chacha20 IV = 4 bytes 計數器（little endian，從 0 開始）+ 12 bytes nonce
  const iv = Buffer.concat([Buffer.alloc(4), nonce]);
  const c = createCipheriv('chacha20', key, iv);
  return Buffer.concat([c.update(data), c.final()]);
}

export function seal(keys, plaintext, nonce = randomBytes(12)) {
  const ct = chacha20(keys.enc, nonce, Buffer.from(plaintext, 'utf8'));
  const tag = hmac(keys.mac, nonce, ct);
  return Buffer.concat([Buffer.from([1]), nonce, ct, tag]).toString('base64');
}

export function open(keys, payload) {
  const b = Buffer.from(String(payload), 'base64');
  if (b.length < 1 + 12 + 32 || b[0] !== 1) return null;
  const nonce = b.subarray(1, 13);
  const ct = b.subarray(13, b.length - 32);
  const tag = b.subarray(b.length - 32);
  if (!timingSafeEqual(tag, hmac(keys.mac, nonce, ct))) return null;
  return chacha20(keys.enc, nonce, ct).toString('utf8');
}
