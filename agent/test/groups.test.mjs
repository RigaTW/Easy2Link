// 群組、配對、隔離與訪客權限的整合測試。
// 需要先在 8790（A）、8791（B）、8792（C）各開一份全新設定的 Easy2Link。
import WebSocket from 'ws';
import assert from 'node:assert/strict';

const LAN = process.env.LAN_IP || '127.0.0.1'; // 這台電腦的區域網路位址，用 LAN_IP 指定
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function open(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue = [];
    const waiters = [];
    let closedErr = null;
    ws.on('close', (code) => {
      closedErr = Object.assign(new Error('closed ' + code), { code });
      for (const w of waiters.splice(0)) w.reject(closedErr);
    });
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      const i = waiters.findIndex((w) => w.match(m));
      if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
      else queue.push(m);
    });
    ws.once('open', () =>
      resolve({
        ws,
        req(msg, expect, timeout = 30000) {
          const match = (m) => m.type === expect || (m.type === 'error' && m.request === msg.type);
          const qi = queue.findIndex(match);
          if (qi < 0 && closedErr) return Promise.reject(closedErr);
          const p = qi >= 0 ? Promise.resolve(queue.splice(qi, 1)[0]) : new Promise((res, rej) => {
            waiters.push({ match, resolve: res, reject: rej });
            setTimeout(() => rej(new Error(`timeout waiting ${expect}`)), timeout);
          });
          ws.send(JSON.stringify(msg));
          return p;
        },
        close: () => ws.close(),
      }),
    );
    ws.once('close', (code) => reject(Object.assign(new Error('closed ' + code), { code })));
    ws.once('error', reject);
  });
}

const local = (port) => open(`ws://127.0.0.1:${port}/ws`);
const remote = (port, q = '') => open(`ws://${LAN}:${port}/ws${q}`);
let pass = 0;
const ok = (name) => console.log(`  ✓ ${name}`, ++pass);

const A = await local(8790);
const B = await local(8791);
const C = await local(8792);

// 1. 建立群組
let r = await A.req({ type: 'createGroup', name: '我家' }, 'group-ok');
assert.equal(r.group.name, '我家');
r = await C.req({ type: 'createGroup', name: '朋友家' }, 'group-ok');
ok('A、C 各自建立群組');

// 2. 未綁定的遠端連線只能 hello/pair
const anon = await remote(8790);
r = await anon.req({ type: 'hello' }, 'hello');
assert.equal(r.role, 'none');
assert.equal(r.name, undefined, '未綁定時不應該看到電腦名稱');
r = await anon.req({ type: 'list' }, 'hosts');
assert.equal(r.type, 'error');
ok('未綁定的連線看不到名稱，也不能列清單');

// 3. 錯誤配對碼
await A.req({ type: 'pairStart' }, 'pairing');
r = await anon.req({ type: 'pair', code: '000000', kind: 'phone' }, 'paired');
assert.equal(r.type, 'error');
ok('錯誤的配對碼會被拒絕');

// 4. B 用配對碼加入 A 的群組
let p = await A.req({ type: 'pairStart' }, 'pairing');
await sleep(6000); // 等廣播
r = await B.req({ type: 'joinGroup', code: p.code }, 'group-ok', 60000);
assert.equal(r.type, 'group-ok', r.message);
assert.equal(r.group.name, '我家');
ok('B 用配對碼加入 A 的群組');

// 5. 配對碼只能用一次
r = await anon.req({ type: 'pair', code: p.code, kind: 'phone' }, 'paired');
assert.equal(r.type, 'error');
ok('配對碼用過後失效');

// 6. 手機配對，拿到密鑰後可以列出 A + B，但看不到 C
p = await A.req({ type: 'pairStart' }, 'pairing');
r = await anon.req({ type: 'pair', code: p.code, kind: 'phone', name: 'test-phone' }, 'paired');
assert.equal(r.type, 'paired');
const secret = r.group.secret;
anon.close();
await sleep(6000);
const phone = await remote(8790, `?token=${encodeURIComponent(secret)}`);
r = await phone.req({ type: 'hello' }, 'hello');
assert.equal(r.role, 'member');
r = await phone.req({ type: 'list' }, 'hosts', 60000);
const names = r.hosts.map((h) => h.name);
console.log('    清單：', names.join('、'));
assert.ok(names.includes('電腦A') && names.includes('電腦B'));
assert.ok(!names.includes('朋友C'), '不同群組不應該出現');
ok('手機看得到 A、B，看不到朋友 C');

// 7. 同一組密鑰連 C 會被拒絕
await assert.rejects(remote(8792, `?token=${encodeURIComponent(secret)}`).then((c) => c.req({ type: 'hello' }, 'hello')), (e) => e.code === 4001);
ok('用 A 的密鑰連朋友 C 會被拒絕');

// 8. 一般成員不能做管理動作
r = await phone.req({ type: 'pairStart' }, 'pairing');
assert.equal(r.type, 'error');
r = await phone.req({ type: 'guestCreate', device: 'x' }, 'guest');
assert.equal(r.type, 'error');
ok('手機不能產生配對碼或建立分享（只能在電腦本機）');

// 9. 訪客：只能看到被分享的那一個
const all = r && (await A.req({ type: 'list' }, 'hosts', 60000));
const self = all.hosts.find((h) => h.self);
const target = self.devices.find((d) => d.online) || self.devices[0];
r = await A.req({ type: 'guestCreate', device: target.id, deviceName: target.name, mode: 'view', hours: 1, label: '小明' }, 'guest');
const gtoken = r.guest.token;
const guest = await remote(8790, `?guest=${encodeURIComponent(gtoken)}`);
r = await guest.req({ type: 'hello' }, 'hello');
assert.equal(r.role, 'guest');
assert.equal(r.guest.mode, 'view');
r = await guest.req({ type: 'list' }, 'hosts', 60000);
assert.equal(r.hosts.length, 1);
assert.equal(r.hosts[0].devices.length, 1);
assert.equal(r.hosts[0].devices[0].id, target.id);
ok(`訪客只看得到「${target.name}」`);
const other = self.devices.find((d) => d.id !== target.id);
r = await guest.req({ type: 'watch', device: other.id }, 'offer');
assert.equal(r.type, 'error');
r = await guest.req({ type: 'power', device: target.id, on: false }, 'power-ok');
assert.equal(r.type, 'error');
ok('訪客不能看其他模擬器，也不能開關');

if (target.online) {
  r = await guest.req({ type: 'watch', device: target.id, quality: '540' }, 'offer', 40000);
  assert.equal(r.type, 'offer', r.message);
  assert.equal(r.viewOnly, true);
  assert.equal(r.width, 960);
  ok(`訪客觀看為唯讀，540p 畫面 ${r.width}x${r.height}`);
  guest.ws.send(JSON.stringify({ type: 'stop' }));
}

// 10. 撤銷後立刻斷線
const closed = new Promise((res) => guest.ws.once('close', (c) => res(c)));
await A.req({ type: 'guestDelete', id: r.guest?.id || (await A.req({ type: 'guestList' }, 'guests')).guests[0].id }, 'guest-deleted');
assert.equal(await closed, 4003);
await assert.rejects(remote(8790, `?guest=${encodeURIComponent(gtoken)}`).then((c) => c.req({ type: 'hello' }, 'hello')), (e) => e.code === 4001);
ok('撤銷分享後訪客立刻斷線，連結失效');

// 11. 畫質：原始解析度
if (target.online) {
  r = await phone.req({ type: 'watch', host: self.id, device: target.id, quality: 'original' }, 'offer', 40000);
  assert.equal(r.type, 'offer', r.message);
  console.log(`    原始解析度 ${r.width}x${r.height}`);
  assert.ok(r.width >= 1280);
  phone.ws.send(JSON.stringify({ type: 'stop' }));
  ok('原始畫質使用模擬器解析度');
}

// 12. 重設密鑰：B 自動更新，舊密鑰失效
r = await A.req({ type: 'rotateSecret' }, 'rotate-ok', 30000);
assert.equal(r.updated, 1);
await assert.rejects(remote(8790, `?token=${encodeURIComponent(secret)}`).then((c) => c.req({ type: 'hello' }, 'hello')), (e) => e.code === 4001);
const listAfter = await A.req({ type: 'list' }, 'hosts', 60000);
assert.ok(!listAfter.hosts.find((h) => h.name === '電腦B').error, '重設後 B 應該還連得上');
ok('重設密鑰後舊手機失效，B 自動跟著更新');

console.log(`\n全部通過：${pass} 項`);
for (const c of [A, B, C, phone]) c.close();
process.exit(0);
