// 好友：兩個不同的群組（兩個人）在同一台電腦上，經由公共 Nostr 中繼站互加好友、分享、撤銷。
// 用法：node test/friends.test.mjs <資料夾>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift';
import { NostrClient, RelayPool } from '../src/nostr.js';
import { newPrivateKey, publicKey, sharedSecret } from '../src/p2pcrypto.js';

const root = process.argv[2];
const agents = [];
function startAgent(name, port) {
  const dir = path.join(root, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port, discoveryPort: port + 100, name, upnp: false }));
  const p = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, EMU_REMOTE_DATA: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', (d) => (p.log += d));
  p.stderr.on('data', (d) => (p.log += d));
  p.dir = dir;
  agents.push(p);
  return p;
}

function admin(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    ws.once('open', () => resolve(wrap(ws)));
    ws.once('error', reject);
  });
}
function wrap(ws) {
  ws.req = (msg, expect, timeout = 30000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`等 ${expect} 逾時`)), timeout);
      const on = (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === expect || (m.type === 'error' && m.request === msg.type)) {
          clearTimeout(t);
          ws.off('message', on);
          m.type === 'error' ? reject(new Error(m.message)) : resolve(m);
        }
      };
      ws.on('message', on);
      ws.send(JSON.stringify(msg));
    });
  return ws;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let n = 0;
async function step(name, fn) {
  const t0 = Date.now();
  await fn();
  results.push(`  ✓ ${name}（${Date.now() - t0} ms）`);
  console.log(results.at(-1));
  n++;
}
const h264 = () =>
  new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000, rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }], parameters: 'profile-level-id=42e02a;packetization-mode=1;level-asymmetry-allowed=1' });

let code = 0;
const pool = new RelayPool(['wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom'], newPrivateKey());
try {
  startAgent('我', 8790);
  startAgent('朋友小明', 8792);
  await sleep(4000);
  const A = await admin(8790); // 我：分享出去
  const B = await admin(8792); // 朋友：接收分享
  pool.start();

  await step('兩邊各自建立群組（各有自己的身分）', async () => {
    await A.req({ type: 'createGroup', name: '我家' }, 'group-ok');
    await B.req({ type: 'createGroup', name: '小明家' }, 'group-ok');
  });
  await sleep(6000); // 等中繼站連線

  let codeA;
  await step('朋友輸入我的好友碼，送出邀請', async () => {
    codeA = (await A.req({ type: 'friendCode' }, 'friend-code')).code;
    assert.match(codeA, /^easy2link:\/\/friend\?g=[0-9a-f]{64}&n=[0-9a-f]{64}/);
    const r = await B.req({ type: 'friendAdd', code: codeA }, 'friend-ok', 40000);
    assert.equal(r.friend.status, 'pending-out');
  });

  let pubB;
  await step('我這邊看到邀請（尚未接受前，對方什麼都看不到）', async () => {
    const l = await A.req({ type: 'friendList' }, 'friends');
    const inv = l.friends.find((f) => f.status === 'pending-in');
    assert.ok(inv, '沒有收到邀請');
    assert.equal(inv.name, '小明家');
    pubB = inv.pub;
    // 用朋友的身分直接連我的電腦：還沒接受，不能列清單
    const cfgB = JSON.parse(readFileSync(path.join(agents[1].dir, 'config.json'), 'utf8'));
    const cfgA = JSON.parse(readFileSync(path.join(agents[0].dir, 'config.json'), 'utf8'));
    const pubA = publicKey(cfgA.group.idKey);
    const c = new NostrClient(pool, publicKey(cfgA.nostrKey), 'friend:' + sharedSecret(cfgB.group.idKey, pubA), { tags: [['f', publicKey(cfgB.group.idKey)]] });
    await assert.rejects(wrap(c).req({ type: 'list' }, 'hosts', 15000), /權限/);
    c.close();
  });

  await step('陌生人（亂造的身分）不能列清單', async () => {
    const cfgA = JSON.parse(readFileSync(path.join(agents[0].dir, 'config.json'), 'utf8'));
    const fake = newPrivateKey();
    const c = new NostrClient(pool, publicKey(cfgA.nostrKey), 'friend:' + sharedSecret(fake, publicKey(cfgA.group.idKey)), { tags: [['f', publicKey(fake)]] });
    await assert.rejects(wrap(c).req({ type: 'list' }, 'hosts', 15000), /權限/);
    c.close();
  });

  await step('我接受邀請，朋友那邊自動變成好友', async () => {
    const r = await A.req({ type: 'friendRespond', pub: pubB, accept: true }, 'friend-ok', 40000);
    assert.equal(r.friend.status, 'friend');
    const l = await B.req({ type: 'friendList' }, 'friends');
    assert.equal(l.friends[0].status, 'friend');
  });

  await step('還沒分享時，朋友看到「我」但沒有模擬器', async () => {
    const { hosts } = await B.req({ type: 'list' }, 'hosts', 60000);
    const fh = hosts.filter((h) => h.friend);
    assert.equal(fh.length, 1);
    assert.equal(fh[0].devices.length, 0);
    assert.equal(fh[0].empty, true);
  });

  let device, other;
  await step('我把一個模擬器分享給朋友（只能觀看）', async () => {
    const { hosts } = await A.req({ type: 'list' }, 'hosts', 60000);
    device = hosts[0].devices.find((d) => d.online);
    other = hosts[0].devices.find((d) => d.id !== device.id);
    assert.ok(device, '沒有可連線的模擬器');
    await A.req({ type: 'friendShareCreate', friend: pubB, device: device.id, deviceName: device.name, mode: 'view', hours: 1 }, 'friend-share');
  });

  let fhost;
  await step('朋友的清單出現這個模擬器，而且只有這一個', async () => {
    const { hosts } = await B.req({ type: 'list' }, 'hosts', 60000);
    fhost = hosts.find((h) => h.friend && h.devices.length);
    assert.ok(fhost, '沒看到分享');
    assert.equal(fhost.friend.name, '我家');
    assert.deepEqual(fhost.devices.map((d) => d.id), [device.id]);
    assert.equal(fhost.devices[0].mode, 'view');
  });

  await step('朋友看不到沒分享的模擬器，也不能開關', async () => {
    if (other) await assert.rejects(B.req({ type: 'watch', host: fhost.id, device: other.id }, 'offer', 30000), /權限/);
    await assert.rejects(B.req({ type: 'power', host: fhost.id, device: device.id, on: false }, 'power-ok'), /不能開關/);
  });

  await step('朋友從自己的控制台觀看：收到畫面，且是唯讀', async () => {
    const offer = await B.req({ type: 'watch', host: fhost.id, device: device.id, quality: '540', fps: 30 }, 'offer', 60000);
    assert.equal(offer.viewOnly, true);
    const pc = new RTCPeerConnection({ codecs: { video: [h264()] }, iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    let packets = 0;
    pc.onTrack.subscribe((t) => t.onReceiveRtp.subscribe(() => packets++));
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise((r) => {
      pc.iceGatheringStateChange.subscribe((s) => s === 'complete' && r());
      setTimeout(r, 4000);
    });
    B.send(JSON.stringify({ type: 'answer', sdp: pc.localDescription.sdp }));
    const t0 = Date.now();
    while (packets < 50 && Date.now() - t0 < 25000) await sleep(200);
    assert.ok(packets >= 50, `只收到 ${packets} 個封包`);
    B.pc = pc;
  });

  await step('撤銷分享：朋友正在看的畫面立刻中斷', async () => {
    const l = await A.req({ type: 'friendList' }, 'friends');
    const sh = l.shares.find((s) => s.device === device.id);
    const cut = new Promise((resolve) => {
      const on = (d) => {
        const m = JSON.parse(d.toString());
        if (m.type === 'error' && /撤銷/.test(m.message)) {
          B.off('message', on);
          resolve(true);
        }
      };
      B.on('message', on);
      setTimeout(() => resolve(false), 20000);
    });
    await A.req({ type: 'friendShareDelete', id: sh.id }, 'friend-share-deleted');
    assert.ok(await cut, '朋友沒有被中斷');
    await B.pc.close();
    const { hosts } = await B.req({ type: 'list' }, 'hosts', 60000);
    assert.ok(!hosts.some((h) => h.friend && h.devices.length), '撤銷後還看得到');
  });

  await step('刪除好友：朋友那邊也自動移除', async () => {
    await A.req({ type: 'friendDelete', pub: pubB }, 'friend-ok');
    let gone = false;
    for (let i = 0; i < 20 && !gone; i++) {
      await sleep(1000);
      gone = (await B.req({ type: 'friendList' }, 'friends')).friends.length === 0;
    }
    assert.ok(gone, '朋友那邊沒有移除');
  });

  await step('雙方互相輸入好友碼：直接成為好友，不用按接受', async () => {
    // 朋友加我、我也加朋友 → 雙方都是好友，不用再按接受
    const codeB = (await B.req({ type: 'friendCode' }, 'friend-code')).code;
    await B.req({ type: 'friendAdd', code: codeA }, 'friend-ok', 40000);
    const r = await A.req({ type: 'friendAdd', code: codeB }, 'friend-ok', 40000);
    assert.equal(r.friend.status, 'friend');
    let ok = false;
    for (let i = 0; i < 20 && !ok; i++) {
      await sleep(1000);
      ok = (await B.req({ type: 'friendList' }, 'friends')).friends[0]?.status === 'friend';
    }
    assert.ok(ok, '朋友那邊沒有變成好友');
  });

  console.log(`\n全部通過：${n} 項`);
  A.close();
  B.close();
} catch (e) {
  code = 1;
  console.log('❌', e.message);
  for (const a of agents) console.log(`--- ${a.dir} ---\n` + a.log.slice(-2500));
} finally {
  pool.close();
  for (const a of agents) a.kill();
  setTimeout(() => process.exit(code), 300);
}
