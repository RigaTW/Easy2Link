// 端對端：只經由公共 Nostr 中繼站連到測試用電腦端（不走區網 WebSocket），
// 完成 hello → list → watch → WebRTC 協商，並確認真的收到畫面封包。
// 也測：錯誤密鑰被拒、分享代碼只能看指定的模擬器、撤銷後立刻失效。
// 用法：node test/nostr.test.mjs <資料夾> <port>
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift';
import { NostrClient, RelayPool } from '../src/nostr.js';
import { newPrivateKey, publicKey } from '../src/p2pcrypto.js';

const dir = process.argv[2];
const port = Number(process.argv[3] || 8795);
mkdirSync(dir, { recursive: true });
const agentKey = newPrivateKey();
const secret = 'test-secret-' + Math.random().toString(36).slice(2);
writeFileSync(
  path.join(dir, 'config.json'),
  JSON.stringify({ port, discoveryPort: port + 1, name: 'Nostr測試機', nostrKey: agentKey, upnp: false, group: { id: 'abcdef1234', name: '測試群組', secret } }),
);
const agent = spawn(process.execPath, ['src/server.js'], { env: { ...process.env, EMU_REMOTE_DATA: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
agent.stdout.on('data', (d) => (log += d));
agent.stderr.on('data', (d) => (log += d));
const target = publicKey(agentKey);

const results = [];
const step = async (name, fn) => {
  const t0 = Date.now();
  try {
    await fn();
    results.push(`✅ ${name}（${Date.now() - t0} ms）`);
  } catch (e) {
    results.push(`❌ ${name}：${e.message}`);
    throw e;
  }
};

const pool = new RelayPool(['wss://nos.lol', 'wss://relay.primal.net', 'wss://nostr.mom', 'wss://offchain.pub'], newPrivateKey());
pool.start();
await new Promise((r) => setTimeout(r, 6000)); // 等兩邊都連上中繼站

function rpc(client, msg, expect, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`等 ${expect} 逾時`)), timeout);
    const on = (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === expect || (m.type === 'error' && m.request === msg.type)) {
        clearTimeout(t);
        client.off('message', on);
        m.type === 'error' ? reject(new Error(m.message)) : resolve(m);
      }
    };
    client.on('message', on);
    client.once('close', (code) => {
      clearTimeout(t);
      reject(new Error(`連線關閉 ${code}`));
    });
    client.send(JSON.stringify(msg));
  });
}

let exitCode = 0;
try {
  const c = new NostrClient(pool, target, secret);
  let hello;
  await step('經由 Nostr 打招呼（成員）', async () => {
    hello = await rpc(c, { type: 'hello' }, 'hello');
    assert.equal(hello.role, 'member');
    assert.equal(hello.via, 'nostr');
    assert.deepEqual(hello.nostr[0], target);
  });
  let device;
  await step('經由 Nostr 取得模擬器清單', async () => {
    const r = await rpc(c, { type: 'list' }, 'hosts', 60000);
    device = r.hosts[0].devices.find((d) => d.online);
    assert.ok(device, '沒有可連線的模擬器');
  });
  await step('經由 Nostr 協商 WebRTC，收到畫面', async () => {
    const offer = await rpc(c, { type: 'watch', device: device.id, quality: '540', fps: 30 }, 'offer', 60000);
    const cands = offer.sdp.split('\r\n').filter((l) => l.startsWith('a=candidate'));
    const types = new Set(cands.map((l) => (/:/.test(l.split(' ')[4]) ? 'IPv6' : 'IPv4') + '-' + l.split(' ')[7]));
    console.log('電腦端提供的候選位址：', [...types].join(', '));
    assert.ok([...types].some((t) => t.endsWith('srflx')), '沒有 STUN 對外位址');
    assert.ok([...types].some((t) => t.startsWith('IPv6')), '沒有 IPv6');
    const pc = new RTCPeerConnection({
      iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
      iceUseIpv6: true,
      codecs: { video: [new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000, rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }], parameters: 'profile-level-id=42e02a;packetization-mode=1;level-asymmetry-allowed=1' })] },
    });
    let packets = 0;
    pc.onTrack.subscribe((track) => track.onReceiveRtp.subscribe(() => packets++));
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise((r) => {
      pc.iceGatheringStateChange.subscribe((s) => s === 'complete' && r());
      setTimeout(r, 4000);
    });
    c.send(JSON.stringify({ type: 'answer', sdp: pc.localDescription.sdp }));
    const t0 = Date.now();
    while (packets < 50 && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 200));
    const pair = pc.iceTransports?.[0]?.connection?.nominated;
    console.log(`收到 ${packets} 個畫面封包；使用的路徑：${pair ? `${pair.localCandidate.host} → ${pair.remoteCandidate.host} (${pair.remoteCandidate.type})` : '未知'}`);
    assert.ok(packets >= 50, `只收到 ${packets} 個封包`);
    c.send(JSON.stringify({ type: 'stop' }));
    await pc.close();
  });
  c.close();

  await step('錯誤的群組密鑰被拒絕', async () => {
    const bad = new NostrClient(pool, target, 'wrong-secret');
    const code = await new Promise((resolve) => {
      bad.once('close', resolve);
      bad.send(JSON.stringify({ type: 'hello' }));
      setTimeout(() => resolve('逾時'), 15000);
    });
    assert.equal(code, 4001);
  });

  // 分享：用本機管理員建立一個只能看 device 的分享
  const admin = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise((r) => admin.once('open', r));
  const g = await rpc(admin, { type: 'guestCreate', device: device.id, deviceName: device.name, mode: 'view', hours: 1, label: '測試朋友' }, 'guest');
  assert.equal(g.npub, target);
  const gc = new NostrClient(pool, target, g.guest.token);
  await step('分享代碼經由 Nostr 只看得到指定的模擬器', async () => {
    const h = await rpc(gc, { type: 'hello' }, 'hello');
    assert.equal(h.role, 'guest');
    assert.equal(h.guest.device, device.id);
    const r = await rpc(gc, { type: 'list' }, 'hosts', 60000);
    assert.deepEqual(r.hosts[0].devices.map((d) => d.id), [device.id]);
    await assert.rejects(rpc(gc, { type: 'power', device: device.id, on: false }, 'power-ok'), /權限/);
  });
  await step('撤銷分享後經由 Nostr 立刻斷線', async () => {
    const closed = new Promise((resolve) => {
      gc.once('close', resolve);
      setTimeout(() => resolve('逾時'), 15000);
    });
    await rpc(admin, { type: 'guestDelete', id: g.guest.id }, 'guest-deleted');
    assert.equal(await closed, 4003);
    const again = new NostrClient(pool, target, g.guest.token);
    const code = await new Promise((resolve) => {
      again.once('close', resolve);
      again.send(JSON.stringify({ type: 'hello' }));
      setTimeout(() => resolve('逾時'), 15000);
    });
    assert.equal(code, 4001);
  });
  admin.close();
} catch (e) {
  exitCode = 1;
  console.log('--- agent log ---\n' + log.slice(-3000));
} finally {
  console.log(results.join('\n'));
  pool.close();
  agent.kill();
  setTimeout(() => process.exit(exitCode), 300);
}
