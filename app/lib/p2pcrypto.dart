// 點對點連線用的密碼學，與電腦端 agent/src/p2pcrypto.js 相同：
//  - secp256k1 BIP-340 Schnorr 簽章（Nostr 事件需要）
//  - ChaCha20 + HMAC-SHA256 加密（用群組密鑰或分享代碼推導出的金鑰）
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';

import 'l10n.dart';

final _p = BigInt.parse('fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f', radix: 16);
final _n = BigInt.parse('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141', radix: 16);
final _g = [
  BigInt.parse('79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', radix: 16),
  BigInt.parse('483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8', radix: 16),
  BigInt.one,
];
final _rng = Random.secure();

BigInt _mod(BigInt a, [BigInt? m]) {
  final mm = m ?? _p;
  final r = a % mm;
  return r.isNegative ? r + mm : r;
}

List<BigInt> _dbl(List<BigInt> pt) {
  final x = pt[0], y = pt[1], z = pt[2];
  if (z == BigInt.zero || y == BigInt.zero) return [BigInt.zero, BigInt.one, BigInt.zero];
  final a = _mod(x * x);
  final b = _mod(y * y);
  final c = _mod(b * b);
  final d = _mod(BigInt.two * (_mod((x + b) * (x + b)) - a - c));
  final e = _mod(BigInt.from(3) * a);
  final f = _mod(e * e);
  final x3 = _mod(f - BigInt.two * d);
  final y3 = _mod(e * (d - x3) - BigInt.from(8) * c);
  final z3 = _mod(BigInt.two * y * z);
  return [x3, y3, z3];
}

List<BigInt> _add(List<BigInt> p1, List<BigInt> p2) {
  if (p1[2] == BigInt.zero) return p2;
  if (p2[2] == BigInt.zero) return p1;
  final z1z1 = _mod(p1[2] * p1[2]);
  final z2z2 = _mod(p2[2] * p2[2]);
  final u1 = _mod(p1[0] * z2z2);
  final u2 = _mod(p2[0] * z1z1);
  final s1 = _mod(p1[1] * p2[2] * z2z2);
  final s2 = _mod(p2[1] * p1[2] * z1z1);
  if (u1 == u2) return s1 == s2 ? _dbl(p1) : [BigInt.zero, BigInt.one, BigInt.zero];
  final h = _mod(u2 - u1);
  final r = _mod(s2 - s1);
  final hh = _mod(h * h);
  final hhh = _mod(h * hh);
  final v = _mod(u1 * hh);
  final x3 = _mod(r * r - hhh - BigInt.two * v);
  final y3 = _mod(r * (v - x3) - s1 * hhh);
  final z3 = _mod(h * p1[2] * p2[2]);
  return [x3, y3, z3];
}

List<BigInt> _mul(BigInt k) {
  var r = [BigInt.zero, BigInt.one, BigInt.zero];
  for (var i = k.bitLength - 1; i >= 0; i--) {
    r = _dbl(r);
    if ((k >> i) & BigInt.one == BigInt.one) r = _add(r, _g);
  }
  return r;
}

List<BigInt> _affine(List<BigInt> pt) {
  final zi = pt[2].modPow(_p - BigInt.two, _p);
  final zi2 = _mod(zi * zi);
  return [_mod(pt[0] * zi2), _mod(pt[1] * zi2 * zi)];
}

BigInt _toBig(List<int> b) => b.isEmpty ? BigInt.zero : BigInt.parse(hexOf(b), radix: 16);
Uint8List _to32(BigInt n) => fromHex(n.toRadixString(16).padLeft(64, '0'));

String hexOf(List<int> b) => b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
Uint8List fromHex(String h) =>
    Uint8List.fromList([for (var i = 0; i < h.length; i += 2) int.parse(h.substring(i, i + 2), radix: 16)]);
Uint8List randomBytes(int n) => Uint8List.fromList(List.generate(n, (_) => _rng.nextInt(256)));

Uint8List _sha(List<List<int>> parts) {
  final out = <int>[];
  for (final p in parts) {
    out.addAll(p);
  }
  return Uint8List.fromList(sha256.convert(out).bytes);
}

Uint8List _tagged(String tag, List<List<int>> parts) {
  final t = sha256.convert(utf8.encode(tag)).bytes;
  return _sha([t, t, ...parts]);
}

String newPrivateKey() {
  while (true) {
    final d = _toBig(randomBytes(32));
    if (d > BigInt.zero && d < _n) return hexOf(_to32(d));
  }
}

String publicKey(String privHex) => hexOf(_to32(_pubPoint(privHex)[0]));

final _pubCache = <String, List<BigInt>>{};
List<BigInt> _pubPoint(String privHex) => _pubCache.putIfAbsent(privHex, () => _affine(_mul(_toBig(fromHex(privHex)))));

Uint8List schnorrSign(List<int> msg, String privHex, [List<int>? aux]) {
  aux ??= randomBytes(32);
  var d = _toBig(fromHex(privHex));
  final p = _pubPoint(privHex);
  if (p[1].isOdd) d = _n - d;
  final auxHash = _tagged('BIP0340/aux', [aux]);
  final dBytes = _to32(d);
  final t = Uint8List.fromList([for (var i = 0; i < 32; i++) dBytes[i] ^ auxHash[i]]);
  final k0 = _mod(_toBig(_tagged('BIP0340/nonce', [t, _to32(p[0]), msg])), _n);
  if (k0 == BigInt.zero) throw StateError(tr('nonce 為 0', 'nonce is 0'));
  final r = _affine(_mul(k0));
  final k = r[1].isOdd ? _n - k0 : k0;
  final e = _mod(_toBig(_tagged('BIP0340/challenge', [_to32(r[0]), _to32(p[0]), msg])), _n);
  return Uint8List.fromList([..._to32(r[0]), ..._to32(_mod(k + e * d, _n))]);
}

// ---------- Nostr 事件 ----------
Map<String, dynamic> signEvent(int kind, List<List<String>> tags, String content, String privHex) {
  final pub = publicKey(privHex);
  final created = DateTime.now().millisecondsSinceEpoch ~/ 1000;
  final id = hexOf(sha256.convert(utf8.encode(jsonEncode([0, pub, created, kind, tags, content]))).bytes);
  return {
    'id': id,
    'pubkey': pub,
    'created_at': created,
    'kind': kind,
    'tags': tags,
    'content': content,
    'sig': hexOf(schnorrSign(fromHex(id), privHex)),
  };
}

// ---------- 加密 ----------
class SharedKeys {
  SharedKeys(this.kid, this.enc, this.mac);
  final String kid;
  final Uint8List enc;
  final Uint8List mac;

  factory SharedKeys.derive(String secret) {
    final h = Hmac(sha256, utf8.encode(secret));
    List<int> f(String label) => h.convert(utf8.encode(label)).bytes;
    return SharedKeys(hexOf(f('emuremote/kid').sublist(0, 8)), Uint8List.fromList(f('emuremote/enc')),
        Uint8List.fromList(f('emuremote/mac')));
  }
}

int _rotl(int v, int c) => ((v << c) | (v >> (32 - c))) & 0xffffffff;

/// ChaCha20（RFC 8439 區塊函式），計數器從 0 開始，與 OpenSSL 'chacha20' 相同。
Uint8List chacha20(Uint8List key, Uint8List nonce, List<int> data) {
  final k = ByteData.sublistView(key);
  final n = ByteData.sublistView(nonce);
  final out = Uint8List(data.length);
  final state = List<int>.filled(16, 0);
  final w = List<int>.filled(16, 0);
  final block = ByteData(64);
  void qr(int a, int b, int c, int d) {
    w[a] = (w[a] + w[b]) & 0xffffffff;
    w[d] = _rotl(w[d] ^ w[a], 16);
    w[c] = (w[c] + w[d]) & 0xffffffff;
    w[b] = _rotl(w[b] ^ w[c], 12);
    w[a] = (w[a] + w[b]) & 0xffffffff;
    w[d] = _rotl(w[d] ^ w[a], 8);
    w[c] = (w[c] + w[d]) & 0xffffffff;
    w[b] = _rotl(w[b] ^ w[c], 7);
  }

  for (var counter = 0, off = 0; off < data.length; counter++, off += 64) {
    state[0] = 0x61707865;
    state[1] = 0x3320646e;
    state[2] = 0x79622d32;
    state[3] = 0x6b206574;
    for (var i = 0; i < 8; i++) {
      state[4 + i] = k.getUint32(i * 4, Endian.little);
    }
    state[12] = counter;
    for (var i = 0; i < 3; i++) {
      state[13 + i] = n.getUint32(i * 4, Endian.little);
    }
    w.setAll(0, state);
    for (var i = 0; i < 10; i++) {
      qr(0, 4, 8, 12);
      qr(1, 5, 9, 13);
      qr(2, 6, 10, 14);
      qr(3, 7, 11, 15);
      qr(0, 5, 10, 15);
      qr(1, 6, 11, 12);
      qr(2, 7, 8, 13);
      qr(3, 4, 9, 14);
    }
    for (var i = 0; i < 16; i++) {
      block.setUint32(i * 4, (w[i] + state[i]) & 0xffffffff, Endian.little);
    }
    for (var i = 0; i < 64 && off + i < data.length; i++) {
      out[off + i] = data[off + i] ^ block.getUint8(i);
    }
  }
  return out;
}

String seal(SharedKeys keys, String plaintext, [Uint8List? nonce]) {
  nonce ??= randomBytes(12);
  final ct = chacha20(keys.enc, nonce, utf8.encode(plaintext));
  final tag = Hmac(sha256, keys.mac).convert([...nonce, ...ct]).bytes;
  return base64.encode([1, ...nonce, ...ct, ...tag]);
}

String? open(SharedKeys keys, String payload) {
  final Uint8List b;
  try {
    b = base64.decode(payload);
  } catch (_) {
    return null;
  }
  if (b.length < 45 || b[0] != 1) return null;
  final nonce = Uint8List.sublistView(b, 1, 13);
  final ct = Uint8List.sublistView(b, 13, b.length - 32);
  final tag = b.sublist(b.length - 32);
  final want = Hmac(sha256, keys.mac).convert([...nonce, ...ct]).bytes;
  var diff = 0;
  for (var i = 0; i < 32; i++) {
    diff |= tag[i] ^ want[i];
  }
  if (diff != 0) return null;
  try {
    return utf8.decode(chacha20(keys.enc, nonce, ct));
  } catch (_) {
    return null;
  }
}
