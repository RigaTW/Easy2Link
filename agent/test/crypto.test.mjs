// 驗證 Schnorr 實作符合 BIP-340 官方測試向量，以及加解密來回
import assert from 'node:assert/strict';
import {
  deriveKeys, newPrivateKey, open, publicKey, schnorrSign, schnorrVerify, seal, signEvent, verifyEvent,
} from '../src/p2pcrypto.js';

const hex = (s) => Buffer.from(s, 'hex');
// BIP-340 test vectors 0、1
const vectors = [
  {
    sk: '0000000000000000000000000000000000000000000000000000000000000003',
    pk: 'F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9',
    aux: '0000000000000000000000000000000000000000000000000000000000000000',
    msg: '0000000000000000000000000000000000000000000000000000000000000000',
    sig: 'E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0',
  },
  {
    sk: 'B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF',
    pk: 'DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659',
    aux: '0000000000000000000000000000000000000000000000000000000000000001',
    msg: '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89',
    sig: '6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A',
  },
];
for (const v of vectors) {
  assert.equal(publicKey(v.sk).toUpperCase(), v.pk, '公鑰');
  const sig = schnorrSign(hex(v.msg), v.sk, hex(v.aux));
  assert.equal(sig.toString('hex').toUpperCase(), v.sig, '簽章');
  assert.ok(schnorrVerify(hex(v.msg), v.pk.toLowerCase(), sig), '驗章');
}
// 竄改後驗章要失敗
const bad = Buffer.from(vectors[1].sig, 'hex');
bad[5] ^= 1;
assert.ok(!schnorrVerify(hex(vectors[1].msg), vectors[1].pk.toLowerCase(), bad));

const sk = newPrivateKey();
const ev = signEvent({ kind: 25871, tags: [['p', publicKey(sk)]], content: 'x' }, sk);
assert.ok(verifyEvent(ev));

const k = deriveKeys('group-secret-for-test');
const box = seal(k, '{"hello":"世界"}');
assert.equal(open(k, box), '{"hello":"世界"}');
assert.equal(open(deriveKeys('other'), box), null, '別的密鑰解不開');
const tampered = Buffer.from(box, 'base64');
tampered[20] ^= 1;
assert.equal(open(k, tampered.toString('base64')), null, '竄改要被發現');

// 給手機端（Dart）比對用的固定輸出
const fixed = seal(k, 'abc', Buffer.alloc(12, 7));
console.log('FIXED', k.kid, fixed);
const t0 = Date.now();
for (let i = 0; i < 10; i++) signEvent({ kind: 1, tags: [], content: String(i) }, sk);
console.log(`crypto ok，簽一個事件約 ${((Date.now() - t0) / 10).toFixed(1)} ms`);
