import http from 'node:http';
import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { ADB } from './adb.js';
import { loadConfig, saveConfig, DATA_DIR, PORTS, newGroupId, newSecret } from './config.js';
import { DESKTOP_ID, desktopAvailable, desktopDevice, desktopDevices, desktopThumb, elevatedStatus, appDevice, isAppId, isMonitorId, monitorDevice, resolveAppWindow, isDesktopLike, listMonitors, listWindows, setElevated } from './desktop.js';
import { discover, resolveSerial as resolveEmulator, setPower } from './emulators.js';
import * as files from './files.js';
import { Friends } from './friends.js';
import { Monitor } from './monitor.js';
import { fixFirewall, netCheck, Upnp } from './network.js';
import { KIND, NostrBridge, RelayPool } from './nostr.js';
import { isTailscaleAddress, tailscaleStatus } from './tailscale.js';
import { deriveKeys, newPrivateKey, publicKey, seal, signEvent } from './p2pcrypto.js';
import { PeerDirectory, localAddresses, openPeer, peerRequest, manualPeer } from './peers.js';
import { thumbnail } from './thumb.js';
import { DEFAULT_UPDATE_REPO, INSTALLED, Updater } from './update.js';
import * as hq from './hq.js';
import * as usb from './usb.js';
import { Viewer, QUALITIES, setIceConfig } from './viewer.js';

export const VERSION = '0.9.61';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.resolve(HERE, '..', 'public');
const QR_LIB = path.resolve(HERE, '..', 'node_modules', 'qrcode-generator', 'dist', 'qrcode.js');
const config = loadConfig();
const directory = new PeerDirectory(config);
const nostrPub = publicKey(config.nostrKey);
directory.npub = nostrPub;
setIceConfig({ stun: config.stun, ports: config.icePorts });
const relayPool = new RelayPool(config.relays, config.nostrKey);
const upnp = config.upnp && config.icePorts ? new Upnp(config.icePorts) : null;
const clients = new Set(); // 所有連線中的用戶端（區網 WebSocket 與 Nostr）
const friends = new Friends(config, {
  pool: relayPool,
  saveConfig: () => saveConfig(),
  myNpubs: () => nostrPubs('member'),
  // 好友清單是整個群組共用的，變動時同步給同群組的其他電腦
  syncToPeers: (list) => {
    if (!config.group) return;
    for (const p of directory.list()) {
      peerRequest(p, config.group.secret, { type: 'friendsSync', friends: list }, 'friends-ok', 6000).catch(() => {});
    }
  },
  // 撤銷分享或刪除好友：立刻中斷對方正在看的畫面
  onRevoked: (pub, device) => {
    for (const c of clients) if (c._friendPub === pub && (!device || c._watching === device)) c.close(4003, 'revoked');
  },
});

// ---------- 掛機監控與通知 ----------
/** 通知的收件標記：由群組密鑰推導，手機不用登記也能訂閱整個群組的通知。 */
export const alertTag = (secret) => createHmac('sha256', secret).update('emuremote/alert').digest('hex');

/** 送給手機（經由公共中繼站，內容用群組密鑰加密）。s：alert＝通知、snap＝定時截圖（舊版 App 只認 alert，不會收到截圖）。 */
function toPhones(s, m) {
  if (!config.group) return;
  const keys = keysFor(config.group.secret);
  const env = { s, t: Date.now(), from: nostrPub, m };
  const ev = signEvent(
    { kind: KIND, tags: [['p', alertTag(config.group.secret)], ['k', keys.kid], ['s', s], ['r', '1']], content: seal(keys, JSON.stringify(env)) },
    config.nostrKey,
  );
  relayPool.publish(ev);
}
const toConsoles = (msg) => {
  for (const c of clients) if (c._role === 'admin' || c._role === 'member') c.readyState === c.OPEN && c.send(JSON.stringify(msg));
};
const snapshots = new Map(); // 模擬器 id → 最新一張定時截圖
const monitor = new Monitor(config, {
  saveConfig: () => saveConfig(),
  onAlert: (a) => {
    const alert = { ...a, host: config.id, hostName: config.name };
    toConsoles({ type: 'alert', alert });
    toPhones('alert', alert);
  },
  onSnapshot: (a) => {
    const snap = { ...a, host: config.id, hostName: config.name };
    snapshots.set(a.device, snap);
    toConsoles({ type: 'snapshot', snap });
    toPhones('snap', snap);
  },
});

// ---------- 自動更新 ----------
const viewing = new Set(); // 正在觀看的連線
const updater = new Updater({
  version: VERSION,
  peers: () => directory.list(),
  request: (p, msg, expect) => peerRequest(p, config.group.secret, msg, expect, 15000),
  secret: () => config.group?.secret || null,
  isBusy: async () => viewing.size > 0 || files.filesBusy() || (await hq.hqBusy()),
  // config.json 的 updateRepo：設成空字串＝不到 GitHub 檢查新版
  repo: () => (config.updateRepo === '' ? null : config.updateRepo || DEFAULT_UPDATE_REPO),
  // 設定裡的「自動更新」：預設開
  auto: () => config.autoUpdate !== false,
});

hq.setGroup({ peers: () => directory.list(), secret: () => config.group?.secret || null });

/** 手機可以經由 Nostr 找的電腦：自己優先，再加上同群組的其他電腦。 */
function nostrPubs(role) {
  if (role === 'guest') return [nostrPub];
  return [nostrPub, ...directory.list().map((p) => p.npub).filter(Boolean)];
}

// 金鑰編號 → 對應的群組或分享（每把密鑰的推導結果快取起來）
const keyCache = new Map();
const keysFor = (secret) => {
  let k = keyCache.get(secret);
  if (!k) keyCache.set(secret, (k = deriveKeys(secret)));
  return k;
};
function resolveKey(kid, fpub) {
  if (config.group && keysFor(config.group.secret).kid === kid) return { keys: keysFor(config.group.secret), role: 'member' };
  for (const g of config.guests || []) {
    if (keysFor(g.token).kid === kid) return findGuest(g.token) ? { keys: keysFor(g.token), role: 'guest', guest: g } : null;
  }
  if (fpub) return friends.resolve(kid, fpub); // 好友（或還不是好友、只能送邀請的人）
  return null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };
const isLocal = (addr = '') => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
// 同一個區網（家裡 Wi-Fi）：頻寬大、延遲低，可以把位元率開高
const isLanAddr = (addr = '') => {
  const a = addr.replace(/^::ffff:/, '');
  return isLocal(addr) || /^(192\.168\.|10\.)/.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a) || /^f[cd]|^fe80:/i.test(a);
};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** 這台電腦可以讓別人連進來的位址：區網優先，Tailscale（100.64.0.0/10）放後面。 */
function shareAddresses() {
  const all = localAddresses({ includeVirtual: false }).map((a) => a.address);
  const isTs = (a) => {
    const [x, y] = a.split('.').map(Number);
    return x === 100 && y >= 64 && y <= 127;
  };
  const isLan = (a) => /^(192\.168\.|10\.)/.test(a) || /^172\.(1[6-9]|2\d|3[01])\./.test(a);
  return [...all.filter(isLan), ...all.filter(isTs)];
}

// ---------- 配對碼 ----------
let pairing = null; // { code, expires, failures }

function startPairing() {
  pairing = { code: String(randomInt(0, 1_000_000)).padStart(6, '0'), expires: Date.now() + 10 * 60_000, failures: 0 };
  return pairing;
}

function tryPair(code) {
  if (!pairing || Date.now() > pairing.expires) return false;
  if (safeEqual(String(code), pairing.code)) {
    pairing = null; // 一組配對碼只能用一次
    return true;
  }
  if (++pairing.failures >= 8) pairing = null; // 猜太多次就作廢
  return false;
}

// ---------- 訪客 ----------
function findGuest(token) {
  if (!token) return null;
  const g = (config.guests || []).find((x) => safeEqual(x.token, token));
  if (!g) return null;
  if (g.expires && Date.now() > g.expires) return null;
  return g;
}

function pruneGuests() {
  const now = Date.now();
  const before = config.guests.length;
  config.guests = config.guests.filter((g) => !g.expires || g.expires > now);
  if (config.guests.length !== before) saveConfig();
}

// ---------- 誰能連 ----------
const hostName = (h) => {
  try {
    return new URL(`http://${h}`).hostname;
  } catch {
    return '';
  }
};
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
/** 這台自己的控制台或程式。別的網站的網頁也能連 localhost，所以還要看網址和來源（Origin）。 */
const isLocalReq = (req) => isLocal(req.socket.remoteAddress) && LOCAL_NAMES.has(hostName(req.headers.host));
/** 瀏覽器送來的要求，來源網頁不是我們自己的：一律不理。（手機 App、其他電腦的 Easy2Link 不會帶 Origin） */
const foreignOrigin = (req) => {
  const o = req.headers.origin;
  if (!o) return false;
  try {
    return new URL(o).host !== req.headers.host;
  } catch {
    return true;
  }
};

/** /files/…：同群組的電腦拿檔案、上傳檔案。 */
async function serveFiles(req, res, url) {
  const end = (code, msg = '') => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(msg);
    req.resume();
  };
  const member = config.group && safeEqual(req.headers['x-easy2link-token'], config.group.secret);
  // x-easy2link：別的網站沒辦法幫使用者加這個標頭
  if (foreignOrigin(req) || !(member || (isLocalReq(req) && req.headers['x-easy2link'] === '1'))) return end(401);
  const [, , what, id, index] = url.pathname.split('/');
  if (req.method === 'GET' && what === 'offer') return files.serveOffer(res, id, index);
  if (req.method !== 'POST' || what !== 'job' || !/^[0-9a-f]{24}$/.test(id || '') || !/^\d{1,4}$/.test(index || '')) return end(404);
  const host = url.searchParams.get('host');
  if (!host || host === config.id) {
    try {
      await files.receive(files.getJob(id), Number(index), req);
      return end(200, 'ok');
    } catch (e) {
      return end(400, e.message);
    }
  }
  // 要給別台的：轉過去
  const peer = config.group && url.searchParams.get('relay') !== '0' && directory.find(host);
  if (!peer) return end(404, '找不到那台電腦');
  let addr;
  try {
    const w = await openPeer(peer, config.group.secret); // 看哪個位址連得到
    addr = new URL(w.url).host;
    w.close();
  } catch {
    return end(502, '連不到那台電腦');
  }
  const out = http.request(`http://${addr}/files/job/${id}/${index}?relay=0`, { method: 'POST', headers: { 'x-easy2link-token': config.group.secret, ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {}) } }, (r) => {
    res.writeHead(r.statusCode, { 'content-type': 'text/plain; charset=utf-8' });
    r.pipe(res);
  });
  out.on('error', () => (res.headersSent ? res.destroy() : end(502, '傳送中斷')));
  req.on('aborted', () => out.destroy());
  req.pipe(out);
}

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: VERSION }));
    return;
  }
  if (url.pathname.startsWith('/update/')) {
    updater.serve(req, res, decodeURIComponent(url.pathname.slice(8)));
    return;
  }
  // 高畫質觀看程式：給同群組的電腦下載
  if (url.pathname === hq.VIEWER_PATH) {
    if (!config.group || !safeEqual(req.headers['x-easy2link-token'], config.group.secret)) {
      res.writeHead(401);
      return res.end();
    }
    return hq.serveViewer(res);
  }
  if (url.pathname.startsWith('/files/')) return serveFiles(req, res, url).catch(() => res.destroy());
  if (url.pathname === '/vendor/qrcode.js') {
    try {
      res.writeHead(200, { 'content-type': MIME['.js'] });
      res.end(await readFile(QR_LIB));
    } catch {
      res.writeHead(404);
      res.end();
    }
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    const body = await readFile(file);
    // 不要快取：更新後重新整理就是新版
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end();
  }
});

/** 模擬器編號 → adb serial；「電腦螢幕」直接回傳 desktop。 */
const resolveSerial = (cfg, id) =>
  isDesktopLike(id)
    ? desktopAvailable()
      ? isAppId(id) ? resolveAppWindow(id) : id
      : Promise.reject(new Error('這台電腦不能分享螢幕'))
    : resolveEmulator(cfg, id);

/** 分享出去的電腦螢幕或視窗，在對方卡片上的樣子。 */
const sharedDesktop = (id, name) => (!desktopAvailable() ? null : isAppId(id) ? appDevice(id, name) : isMonitorId(id) ? monitorDevice(id, name) : desktopDevice());

/** 建立訪客分享（分享連結），回傳要給對方的資訊（這台電腦的位址與 Nostr 公鑰）。 */
function createGuest(m) {
  const hours = Number(m.hours) || 0;
  const g = {
    id: randomBytes(4).toString('hex'),
    token: randomBytes(18).toString('base64url'),
    device: String(m.device),
    deviceName: String(m.deviceName || ''),
    mode: m.mode === 'control' ? 'control' : 'view',
    label: String(m.label || '').trim().slice(0, 40) || '朋友',
    expires: hours > 0 ? Date.now() + hours * 3600_000 : null,
    createdAt: Date.now(),
  };
  config.guests.push(g);
  saveConfig();
  return { guest: g, addresses: shareAddresses(), port: config.port, npub: nostrPub };
}

function deleteGuest(id) {
  saveConfig({ guests: config.guests.filter((g) => g.id !== id) });
  for (const c of clients) if (c._guestId === id) c.close(4003, 'revoked');
}

/** 這台電腦保存的分享：訪客（分享連結）和好友。 */
function localShares() {
  pruneGuests();
  return {
    guests: config.guests,
    friendShares: friends.shares().map((s) => ({ ...s, friendName: friends.find(s.friend)?.name || '' })),
    addresses: shareAddresses(),
    port: config.port,
    npub: nostrPub,
  };
}

/** onPart：每拿到一台電腦的清單就先回報（主頁不用等最慢的那台才顯示） */
async function hostsList(allowRelay, onPart = () => {}) {
  // live：這台會做主頁的即時縮圖（360p 小串流）；舊版沒有這個欄位，觀看端就只用截圖
  const self = { id: config.id, name: config.name, self: true, live: true, devices: [] };
  const friendHosts = allowRelay ? friends.friendHosts().catch(() => []) : Promise.resolve([]);
  try {
    self.devices = await discover(config);
  } catch (e) {
    self.error = e.message;
  }
  // 電腦螢幕：自己群組都看得到；好友、訪客要另外分享（見 friendDevices 和 guest 的清單）
  if (desktopAvailable()) self.devices.unshift(...(await desktopDevices()));
  if (!allowRelay) return [self];
  onPart([self]);
  const others = await Promise.all(
    directory.list().map(async (p) => {
      let h;
      try {
        const m = await peerRequest(p, config.group.secret, { type: 'list' }, 'hosts', 15000);
        const x = m.hosts[0];
        h = { id: p.id, name: x.name, live: !!x.live, devices: x.devices, error: x.error };
      } catch (e) {
        h = { id: p.id, name: p.name || p.addresses[0], devices: [], error: e.message };
      }
      onPart([h]);
      return h;
    }),
  );
  const fh = await friendHosts;
  if (fh.length) onPart(fh);
  return [self, ...others, ...fh];
}

/** 好友能看到的：這台電腦上分享給他的模擬器（附上權限）。 */
async function friendDevices(pub) {
  const shares = friends.shares(pub);
  const all = await discover(config);
  return shares
    .map((s) => {
      const d = s.device === DESKTOP_ID || isMonitorId(s.device) || isAppId(s.device) ? sharedDesktop(s.device, s.deviceName) : all.find((x) => x.id === s.device);
      return d ? { ...d, mode: s.mode, expires: s.expires } : null;
    })
    .filter(Boolean);
}

function groupInfo() {
  return config.group ? { id: config.group.id, name: config.group.name } : null;
}

process.on('exit', () => hq.stopSunshine()); // Easy2Link 結束時一起關掉 Sunshine

const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('error', () => {}); // 由下面的 server.on('error') 處理；沒有這行會直接當掉

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  if (foreignOrigin(req)) return ws.close(4003, 'origin');
  const local = isLocalReq(req);
  const token = url.searchParams.get('token');
  const guestToken = url.searchParams.get('guest');

  let role = 'none';
  let guest = null;
  if (local) role = 'admin';
  else if (config.group && token && safeEqual(token, config.group.secret)) role = 'member';
  else if ((guest = findGuest(guestToken))) role = 'guest';
  else if (token || guestToken) {
    ws.close(4001, 'unauthorized');
    return;
  }
  // USB 橋接的資料通道：同群組的電腦（群組密鑰驗證過）轉送到這台本機的 usbipd
  if (url.searchParams.get('usb') === '1') {
    if ((role !== 'member' && role !== 'admin') || config.usb !== true || process.platform !== 'win32') return ws.close(4003, 'usb off');
    return usb.serveTunnel(ws);
  }
  attachClient(ws, { local, role, guest, allowRelay: url.searchParams.get('relay') !== '0', via: 'lan', lan: isLanAddr(req.socket.remoteAddress) });
});

const FRIEND_ROLES = ['friend', 'pending', 'stranger'];

/** 處理一個用戶端的所有訊息。ws 可以是真的 WebSocket，也可以是經由 Nostr 的虛擬連線。 */
function attachClient(ws, { local, role, guest, friend, allowRelay, via, lan = false }) {
  clients.add(ws);
  ws._role = role;
  if (friend) ws._friendPub = friend.pub;
  const send = (m) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  const need = (...roles) => {
    if (!roles.includes(role)) throw new Error(role === 'none' ? '尚未綁定' : '沒有權限');
  };
  const needGroup = () => {
    if (!config.group) throw new Error('這台電腦還沒有建立或加入群組');
  };
  let viewer = null;
  let proxy = null;

  /** 在模擬器所在的電腦上執行：本機直接做，同群組的其他電腦就轉過去。 */
  const onHost = async (m, expect, local, pick, timeout = 20000) => {
    const remote = m.host && m.host !== config.id ? m.host : null;
    if (!remote) return local();
    if (remote.startsWith('friend:')) throw new Error('不能操作朋友的電腦');
    needGroup();
    if (!allowRelay) throw new Error('不能再轉接');
    const peer = directory.find(remote);
    if (!peer) throw new Error('找不到那台電腦');
    const { host, ...rest } = m;
    return pick(await peerRequest(peer, config.group.secret, rest, expect, timeout));
  };

  const stopWatching = () => {
    viewing.delete(ws);
    viewer?.close();
    viewer = null;
    if (proxy) {
      const p = proxy;
      proxy = null; // 先清掉，關閉時才不會再通知「串流已關閉」
      try {
        p.send(JSON.stringify({ type: 'stop' }));
      } catch {}
      p.close();
    }
  };

  ws.on('message', async (raw) => {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const remoteHost = m.host && m.host !== config.id ? m.host : null;
    try {
      switch (m.type) {
        case 'hello':
          if (FRIEND_ROLES.includes(role)) {
            send({ type: 'hello', version: VERSION, role, via, id: config.id, name: config.name });
            break;
          }
          send({
            type: 'hello',
            version: VERSION,
            role,
            local,
            via,
            ...(role === 'none' ? {} : { id: config.id, name: config.name, group: groupInfo(), nostr: nostrPubs(role), relays: config.relays }),
            ...(role === 'admin' || role === 'member' ? { app: updater.appInfo(), platform: process.platform } : {}),
            ...(role === 'admin' ? { phones: config.phonesPaired || 0, autoLdAdb: config.autoLdAdb !== false, usb: config.usb === true } : {}),
            ...(role === 'guest' ? { guest: { device: guest.device, deviceName: guest.deviceName, mode: guest.mode, label: guest.label } } : {}),
          });
          break;

        // ---------- 配對（未綁定的裝置也能呼叫） ----------
        case 'pair': {
          if (!config.group) throw new Error('這台電腦沒有群組');
          if (!tryPair(m.code)) throw new Error('配對碼錯誤或已過期');
          console.log(`配對成功：${m.kind === 'pc' ? '電腦' : '裝置'}「${String(m.name || '').slice(0, 40)}」`);
          if (m.kind === 'phone') saveConfig({ phonesPaired: (config.phonesPaired || 0) + 1 }); // 給「開始使用」清單看的
          send({
            type: 'paired',
            group: config.group,
            host: { id: config.id, name: config.name },
            addresses: shareAddresses(),
            port: config.port,
            nostr: nostrPubs('member'),
            relays: config.relays,
          });
          break;
        }

        // ---------- 好友之間（經由 Nostr，對方是別的群組） ----------
        case 'friendRequest':
        case 'friendAccept':
        case 'friendRemove':
          need(...FRIEND_ROLES);
          send(friends.handle(role, friend, m));
          break;

        // ---------- 清單與觀看 ----------
        case 'list': {
          if (role === 'friend') {
            send({ type: 'hosts', hosts: [{ id: config.id, name: config.name, devices: await friendDevices(friend.pub) }] });
            break;
          }
          need('admin', 'member', 'guest');
          if (role === 'guest') {
            const devices =
              guest.device === DESKTOP_ID || isMonitorId(guest.device) || isAppId(guest.device)
                ? [sharedDesktop(guest.device, guest.deviceName)].filter(Boolean)
                : (await discover(config)).filter((d) => d.id === guest.device);
            send({ type: 'hosts', hosts: [{ id: config.id, name: config.name, self: true, devices }] });
          } else {
            send({ type: 'hosts', hosts: await hostsList(allowRelay && !!config.group, (hosts) => send({ type: 'hosts-part', hosts })) });
          }
          break;
        }
        case 'watch': {
          need('admin', 'member', 'guest', 'friend');
          stopWatching();
          // 主頁的即時縮圖不算「有人在看」（不然控制台開著就永遠不會自動更新）
          if (!m.thumb) viewing.add(ws);
          const q = { quality: m.quality, fps: m.fps, ...(m.thumb ? { thumb: true } : {}) };
          if (role === 'friend') {
            const share = remoteHost ? null : friends.shares(friend.pub).find((s) => s.device === m.device);
            if (!share) throw new Error('沒有權限');
            const serial = await resolveSerial(config, m.device);
            ws._watching = m.device;
            viewer = new Viewer(serial, send, { ...q, lan, allowControl: share.mode === 'control', restricted: true });
            await viewer.start();
          } else if (remoteHost?.startsWith('friend:')) {
            // 朋友分享給我們的模擬器：由這台電腦經由 Nostr 代為協商，畫面由朋友的電腦直接傳給觀看的裝置
            const [, fpub, npub] = remoteHost.split(':');
            const f = friends.find(fpub);
            if (!f || f.status !== 'friend' || !npub) throw new Error('對方不是你的好友');
            proxy = friends.open(f, npub, { keepalive: true });
            const p = proxy;
            p.on('message', (data) => {
              const x = JSON.parse(data.toString());
              if (x.type === 'pong') return;
              ws.readyState === ws.OPEN && ws.send(data.toString());
            });
            p.on('close', (code) => {
              if (proxy !== p) return;
              send(code === 4003 || code === 4001 ? { type: 'error', request: 'watch', message: '朋友已撤銷分享' } : { type: 'closed' });
            });
            p.send(JSON.stringify({ type: 'watch', device: m.device, ...q }));
          } else if (role === 'guest') {
            if (remoteHost || m.device !== guest.device) throw new Error('沒有權限');
            const serial = await resolveSerial(config, m.device);
            viewer = new Viewer(serial, send, { ...q, lan, allowControl: guest.mode === 'control', restricted: true });
            await viewer.start();
          } else if (remoteHost) {
            needGroup();
            if (!allowRelay) throw new Error('不能再轉接');
            const peer = directory.find(remoteHost);
            if (!peer) throw new Error('找不到那台電腦');
            proxy = await openPeer(peer, config.group.secret);
            const p = proxy;
            p.on('message', (data) => ws.readyState === ws.OPEN && ws.send(data.toString()));
            p.on('close', () => {
              if (proxy === p) send({ type: 'closed' });
            });
            p.send(JSON.stringify({ type: 'watch', device: m.device, ...q }));
          } else {
            const serial = await resolveSerial(config, m.device);
            viewer = new Viewer(serial, send, { ...q, lan, clipboard: true });
            await viewer.start();
          }
          break;
        }
        case 'answer':
        case 'candidate':
          if (proxy) proxy.send(JSON.stringify(m));
          else if (m.type === 'answer') await viewer?.answer(m.sdp);
          else await viewer?.addCandidate(m.candidate);
          break;
        case 'stop':
          stopWatching();
          break;
        case 'ping':
          send({ type: 'pong' });
          break;
        case 'netCheck':
          need('admin');
          send({ type: 'netcheck', ...(await netCheck({ upnp, relays: relayPool.status() })), npub: nostrPub });
          break;
        // ---------- 電腦螢幕：個別視窗、系統管理員模式 ----------
        case 'windowList':
          need('admin', 'member');
          send({ type: 'windows', host: m.host || config.id, windows: await onHost(m, 'windows', () => listWindows(), (r) => r.windows) });
          break;
        // ---------- 視窗之間傳檔案 ----------
        // 那台剪貼簿裡複製的檔案（畫面上按 Ctrl+C 之後問）
        case 'fileClip':
          need('admin', 'member');
          send({ type: 'file-clip', host: m.host || config.id, clip: await onHost(m, 'file-clip', () => files.clipOffer(), (r) => r.clip) });
          break;
        case 'fileOffer':
          need('admin', 'member');
          send({ type: 'file-offer', files: files.offerList(m.offer) });
          break;
        // m.host 這台收檔案：m.offer＝向 m.from 那台拿；沒有 offer＝等觀看的那台上傳 m.files
        case 'fileStart': {
          need('admin', 'member');
          const job = await onHost(
            m,
            'file-job',
            async () => {
              const serial = m.to === 'emu' ? await resolveEmulator(config, String(m.device)) : null;
              if (!m.offer) return files.jobInfo(await files.createJob({ files: m.files, to: m.to, serial }));
              const offer = String(m.offer);
              if (!/^[0-9a-f]{24}$/.test(offer)) throw new Error('檔案編號不正確');
              let peer = null;
              let list;
              if (m.from === config.id) list = files.offerList(offer);
              else {
                needGroup();
                peer = directory.find(String(m.from || ''));
                if (!peer) throw new Error(`「${config.name}」找不到來源電腦`);
                list = (await peerRequest(peer, config.group.secret, { type: 'fileOffer', offer }, 'file-offer', 15000)).files;
              }
              const j = await files.createJob({ files: list, to: m.to, serial });
              files.pull(j, offer, peer, config.group?.secret);
              return files.jobInfo(j);
            },
            (r) => r.job,
            40000,
          );
          send({ type: 'file-job', host: m.host || config.id, job });
          break;
        }
        case 'fileJob':
        case 'fileCancel':
          need('admin', 'member');
          send({
            type: 'file-job',
            host: m.host || config.id,
            job: await onHost(m, 'file-job', () => {
              const j = files.getJob(m.id);
              if (m.type === 'fileCancel') files.cancel(j);
              return files.jobInfo(j);
            }, (r) => r.job),
          });
          break;
        case 'monitorList':
          need('admin', 'member');
          send({ type: 'monitors', host: m.host || config.id, monitors: await onHost(m, 'monitors', () => listMonitors(), (r) => r.monitors) });
          break;
        case 'desktopElevation':
          need('admin', 'member');
          send({
            type: 'desktop-elevation',
            host: m.host || config.id,
            ...(await onHost(m, 'desktop-elevation', async () => ({ available: desktopAvailable(), ...(await elevatedStatus()) }), ({ type, host, ...r }) => r)),
          });
          break;
        case 'desktopElevationSet':
          need('admin');
          if (!local) throw new Error('要在那台電腦前面操作（Windows 會跳出系統管理員確認視窗）');
          await setElevated(!!m.on);
          send({ type: 'desktop-elevation', host: config.id, available: true, ...(await elevatedStatus()) });
          break;
        // ---------- 高畫質（Sunshine＋高畫質觀看程式，電腦對電腦） ----------
        // 被看的電腦：啟動 Sunshine，回答看的電腦是不是已經配對過
        case 'hqStart':
        case 'hqState': {
          need('admin', 'member');
          if (process.platform !== 'win32') throw new Error('高畫質目前只支援 Windows 電腦');
          if (m.type === 'hqStart') hq.startSunshine(config.name).catch(() => {});
          const st = hq.sunshineState();
          send({ type: 'hq-state', ...st, ...(await hq.primaryDisplay().then((d) => ({ hz: d.hz, width: d.w, height: d.h }))), paired: st.ready ? await hq.isPaired(String(m.client || '')).catch(() => false) : false });
          break;
        }
        // ---------- USB 橋接 ----------
        // 某台電腦的 USB 裝置（這台或同群組的另一台）
        case 'usbList': {
          need('admin', 'member');
          const r = await onHost(
            m,
            'usb-list',
            async () => {
              if (config.usb !== true || process.platform !== 'win32') return { enabled: false, devices: [] };
              return { enabled: true, installed: usb.installed().server, devices: await usb.listDevices() };
            },
            ({ type, host, ...x }) => x,
            30000,
          );
          send({ type: 'usb-list', host: m.host || config.id, ...r });
          break;
        }
        // 同群組的電腦要用這台的裝置／用完了
        case 'usbBind':
        case 'usbUnbind': {
          need('admin', 'member');
          if (config.usb !== true) throw new Error(`「${config.name}」沒有開啟 USB 橋接`);
          if (m.type === 'usbBind') await usb.bindDevice(String(m.busid || ''), String(m.client || '').slice(0, 60) || '其他電腦');
          else await usb.unbindDevice(String(m.busid || ''));
          send({ type: m.type === 'usbBind' ? 'usb-bound' : 'usb-unbound', busid: m.busid });
          break;
        }
        case 'usbStatus':
          need('admin');
          send({ type: 'usb-status', enabled: config.usb === true, installed: usb.installed(), attachments: usb.attachments() });
          break;
        case 'usbInstall': {
          need('admin');
          const parts = (Array.isArray(m.parts) ? m.parts : []).filter((x) => x === 'server' || x === 'client');
          try {
            await usb.install(parts, (text) => send({ type: 'usb-progress', text }));
          } catch (e) {
            // 有 VirtualBox 的電腦不裝分享端，但開關照樣打開（還是能連接其他電腦的 USB）
            if (e.code !== 'vbox') throw e;
            send({ type: 'usb-installed', installed: usb.installed(), notice: e.message });
            break;
          }
          send({ type: 'usb-installed', installed: usb.installed() });
          break;
        }
        case 'usbAttach': {
          need('admin');
          needGroup();
          if (config.usb !== true) throw new Error('這台沒有開啟 USB 橋接（設定 → USB 橋接）');
          const peer = directory.find(String(m.host || ''));
          if (!peer) throw new Error('找不到那台電腦');
          const busid = String(m.busid || '');
          const secret = config.group.secret;
          send({ type: 'usb-progress', text: `請「${peer.name}」分享這個裝置…` });
          await peerRequest(peer, secret, { type: 'usbBind', busid, client: config.name }, 'usb-bound', 60000);
          send({ type: 'usb-progress', text: '連接到這台…' });
          try {
            const a = await usb.attach(peer, secret, { host: peer.id, hostName: peer.name, busid, name: String(m.name || 'USB 裝置').slice(0, 120) });
            send({ type: 'usb-attached', ...a });
          } catch (e) {
            peerRequest(peer, secret, { type: 'usbUnbind', busid }, 'usb-unbound', 30000).catch(() => {});
            throw e;
          }
          break;
        }
        case 'usbDetach': {
          need('admin');
          const a = await usb.detach(String(m.host || ''), String(m.busid || ''));
          const peer = directory.find(String(m.host || ''));
          if (peer && config.group) peerRequest(peer, config.group.secret, { type: 'usbUnbind', busid: m.busid }, 'usb-unbound', 30000).catch(() => {});
          send({ type: 'usb-detached', host: m.host, busid: m.busid, ok: a?.ok !== false });
          break;
        }

        case 'tailscaleStatus':
          need('admin');
          send({ type: 'tailscale', ...(await tailscaleStatus()) });
          break;
        case 'hqSas':
          need('admin', 'member');
          await hq.sendSas();
          send({ type: 'hq-sas' });
          break;
        case 'hqPin':
          need('admin', 'member');
          await hq.acceptPin(m.pin, String(m.client || ''));
          send({ type: 'hq-paired' });
          break;
        // 看的電腦（只能在本機的控制台按）：請對方啟動 Sunshine、自動配對、開觀看程式
        case 'hqWatch': {
          need('admin');
          if (!local) throw new Error('只能在這台電腦上操作');
          needGroup();
          const peer = directory.find(m.host);
          if (!peer) throw new Error('找不到那台電腦（要在同一個區網，或兩台都登入同一個 Tailscale）');
          const who = peer.name || peer.addresses[0];
          const status = (text) => send({ type: 'hq-status', text });
          const client = `${config.name}-${config.id.slice(0, 6)}`;
          const secret = config.group.secret;
          const ask = (type) => peerRequest(peer, secret, { type, client }, 'hq-state', 15000);
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          // embed：控制台是 Easy2Link 自己的視窗時，觀看程式的畫面嵌在那個視窗裡
          const embed = Number.isSafeInteger(m.embed) && m.embed > 0 ? m.embed : 0;
          const ml = hq.ensureViewer(status);
          ml.catch(() => {});
          status(`請「${who}」啟動 Sunshine…`);
          // 1. 等對方的 Sunshine 啟動（第一次要下載、偵測顯示卡）
          let st = await ask('hqStart');
          for (const end = Date.now() + 300000; !st.ready; st = await ask('hqState')) {
            if (st.error) throw new Error(`${who}：${st.error}`);
            if (Date.now() > end) throw new Error(`${who} 的 Sunshine 啟動逾時（${st.text || '沒有回應'}）`);
            status(`${who}：${st.text || '處理中…'}`);
            await wait(1500);
          }
          await ml;
          // 2. 連得到才繼續：區網優先，不在同一個區網就走 Tailscale；連不到通常是那台的防火牆還沒開放
          let addr = null;
          for (const end = Date.now() + 300000; !(addr = await hq.pickAddress(peer.addresses)); st = await ask('hqState')) {
            if (st.firewall === 'denied') throw new Error(`連不到「${who}」：那台沒有開放防火牆。請在「${who}」上按「是」允許（再按一次「高畫質」會重新詢問）`);
            if (Date.now() > end) {
              const viaTs = peer.addresses.some(isTailscaleAddress);
              throw new Error(viaTs ? `透過 Tailscale 連不到「${who}」的高畫質：請在「${who}」再按一次「高畫質」並按「是」（開放 Tailscale）` : `連不到「${who}」的 Sunshine（可能被防火牆擋住）`);
            }
            status(st.firewall === 'pending' ? `請到「${who}」那台電腦上按「是」（開放防火牆給區網，只要一次）…` : `正在連線到「${who}」…`);
            await wait(2000);
          }
          // 3. 第一次：自動配對
          if (!st.paired) {
            status('自動配對中…');
            const pin = hq.newPin();
            const pair = await hq.moonlightPair(addr, pin, status, embed);
            try {
              await peerRequest(peer, secret, { type: 'hqPin', pin, client }, 'hq-paired', 60000);
            } catch (e) {
              pair.proc.kill();
              throw e;
            }
            // 觀看程式配對完不會自己關：看到最後一步（pairchallenge）再等它把設定存好
            for (let i = 0; i < 40 && pair.proc.exitCode === null && !/pairchallenge/.test(pair.log()); i++) await wait(250);
            await wait(2500);
            if (pair.proc.exitCode === null) pair.proc.kill();
          }
          status('開始串流…');
          const wan = isTailscaleAddress(addr);
          if (wan) status(`透過 Tailscale 連線到「${who}」…`);
          // 那台的螢幕：有好幾個時，工具列可以切換；m.device（desktop:<編號>）＝一開始就看那個螢幕
          let mons = [];
          try {
            mons = (await peerRequest(peer, secret, { type: 'monitorList' }, 'monitors', 8000)).monitors || [];
          } catch {}
          const main = mons.find((x) => x.primary) || mons[0];
          const want = (isMonitorId(m.device) && mons.find((x) => x.id === m.device)) || main;
          // 解析度、更新率：用要看的那個螢幕；問不到清單就用 hq-state 回報的主螢幕
          const remoteRes = want?.width && want?.height ? { w: want.width, h: want.height } : st.width && st.height ? { w: Number(st.width), h: Number(st.height) } : null;
          const remoteHz = Number(want && want !== main ? want.hz : st.hz || want?.hz) || 60;
          const r = await hq.moonlightStream(addr, status, embed, (cmd) => {
            if (cmd === 'SAS') {
              peerRequest(peer, secret, { type: 'hqSas', client }, 'hq-sas', 15000)
                .then(() => console.log(`高畫質：已在「${who}」送出 Ctrl+Alt+Del`))
                .catch((e) => console.log(`高畫質：Ctrl+Alt+Del 失敗：${e.message}`));
            }
          }, { wan, remoteHz, remoteRes, displays: mons.length, display: want?.index || 0 });
          send({ type: 'hq-started', name: who, via: wan ? 'tailscale' : 'lan', ...r });
          break;
        }

        case 'fixFirewall':
          need('admin');
          if (!local) throw new Error('只能在這台電腦上操作');
          send({ type: 'firewall', ok: await fixFirewall() });
          break;
        case 'power': {
          need('admin', 'member');
          if (remoteHost?.startsWith('friend:')) throw new Error('不能開關朋友的模擬器');
          if (isDesktopLike(m.device)) throw new Error('電腦螢幕不能開關');
          if (remoteHost) {
            needGroup();
            const peer = directory.find(remoteHost);
            if (!peer) throw new Error('找不到那台電腦');
            await peerRequest(peer, config.group.secret, { type: 'power', device: m.device, on: m.on, restart: m.restart }, 'power-ok', 100000);
          } else {
            if (!m.on || m.restart) monitor.expectOff(m.device);
            await setPower(config, m.device, m.restart ? 'restart' : !!m.on);
          }
          send({ type: 'power-ok', device: m.device, on: !!m.on });
          break;
        }
        case 'thumb': {
          // 模擬器卡片上的小縮圖（不經過朋友，避免替別人的電腦截圖）
          need('admin', 'member', 'guest', 'friend');
          if (remoteHost?.startsWith('friend:')) throw new Error('沒有縮圖');
          let data;
          if (remoteHost) {
            if (role === 'guest' || role === 'friend') throw new Error('沒有權限');
            needGroup();
            if (!allowRelay) throw new Error('不能再轉接');
            const peer = directory.find(remoteHost);
            if (!peer) throw new Error('找不到那台電腦');
            data = (await peerRequest(peer, config.group.secret, { type: 'thumb', device: m.device }, 'thumb', 20000)).data;
          } else {
            if (role === 'guest' && m.device !== guest.device) throw new Error('沒有權限');
            if (role === 'friend' && !friends.shares(friend.pub).some((s) => s.device === m.device)) throw new Error('沒有權限');
            if (isAppId(m.device)) throw new Error('視窗沒有縮圖');
            data = m.device === DESKTOP_ID || isMonitorId(m.device) ? await desktopThumb(m.device) : await thumbnail(await resolveSerial(config, m.device));
          }
          send({ type: 'thumb', host: m.host, device: m.device, data });
          break;
        }

        // ---------- 掛機監控 ----------
        case 'monitorGet':
          need('admin', 'member');
          send({
            type: 'monitor',
            host: m.host || config.id,
            ...(await onHost(m, 'monitor', () => ({ items: monitor.list(), screen: monitor.screenInfo() }), (r) => ({ items: r.items, screen: r.screen || null }))),
          });
          break;
        case 'sampleSave':
          // 「存成範例」：把模擬器目前的畫面和上面讀到的字存到那台電腦的範例資料夾
          need('admin', 'member');
          send({
            type: 'sample-ok',
            device: m.device,
            ...(await onHost(m, 'sample-ok', () => monitor.saveSample(String(m.device), String(m.label || 'other')), ({ type, ...r }) => r, 40000)),
          });
          break;
        case 'monitorSet':
          need('admin', 'member');
          if (isDesktopLike(m.device)) throw new Error('電腦螢幕不能設定掛機監控');
          send({
            type: 'monitor-ok',
            device: m.device,
            item: await onHost(m, 'monitor-ok', () => monitor.set(String(m.device), m), (r) => r.item),
          });
          break;
        // 遊戲數值的校準畫面：截圖＋用指定的框讀一次（rects 沒傳就用已存的）
        case 'gameCalib':
          need('admin', 'member');
          if (isDesktopLike(m.device)) throw new Error('電腦螢幕不能設定');
          send({
            type: 'game-calib',
            device: m.device,
            ...(await onHost(m, 'game-calib', () => monitor.calibrate(String(m.device), m.rects || null), ({ type, device, ...r }) => r, 40000)),
          });
          break;
        // 試按一次回村按鈕（使用者自己在校準畫面按的）
        case 'gameTap':
          need('admin', 'member');
          await onHost(m, 'game-tap-ok', () => monitor.tapTest(String(m.device), m.tap || null), () => null, 20000);
          send({ type: 'game-tap-ok', device: m.device });
          break;
        case 'launchGame':
          need('admin', 'member');
          await onHost(m, 'launch-ok', () => monitor.launchGame(String(m.device), m.pkg), () => null, 30000);
          send({ type: 'launch-ok', device: m.device });
          break;
        case 'alertTest':
          need('admin', 'member');
          monitor.test();
          send({ type: 'alert-test-ok' });
          break;
        case 'alerts': {
          need('admin', 'member');
          const mine = monitor.history.map((a) => ({ ...a, host: config.id, hostName: config.name }));
          if (!m.all || !config.group || !allowRelay) {
            send({ type: 'alerts', alerts: mine });
            break;
          }
          const others = await Promise.all(
            directory.list().map((p) =>
              peerRequest(p, config.group.secret, { type: 'alerts' }, 'alerts', 8000).then((r) => r.alerts || [], () => []),
            ),
          );
          send({ type: 'alerts', alerts: [...mine, ...others.flat()].sort((a, b) => a.t - b.t).slice(-200) });
          break;
        }

        case 'alertsClear': {
          // 清除通知紀錄；all：連同群組裡其他電腦的紀錄一起清
          need('admin', 'member');
          monitor.clearHistory();
          if (m.all && config.group && allowRelay) {
            await Promise.all(
              directory.list().map((p) => peerRequest(p, config.group.secret, { type: 'alertsClear' }, 'alerts-cleared', 8000).catch(() => {})),
            );
          }
          send({ type: 'alerts-cleared' });
          break;
        }

        // ---------- 自動更新 ----------
        case 'updateInfo':
          need('admin', 'member');
          send({ type: 'update-info', ...updater.info() });
          break;
        // 群組裡每台電腦的版本（舊版也回答 updateInfo，所以都問得到）
        case 'groupVersions': {
          need('admin');
          needGroup();
          const hosts = await Promise.all(
            directory.list().map(async (p) => {
              try {
                const r = await peerRequest(p, config.group.secret, { type: 'updateInfo' }, 'update-info', 8000);
                return { id: p.id, name: p.name || p.addresses[0], version: r.version || null, online: true };
              } catch (e) {
                return { id: p.id, name: p.name || p.addresses[0], version: null, online: false, error: e.message };
              }
            }),
          );
          send({ type: 'group-versions', self: { id: config.id, name: config.name, version: VERSION }, hosts });
          break;
        }
        // 叫群組裡的另一台電腦檢查更新（有新版就自動安裝、重新啟動）：先回答，再在背景檢查
        case 'updateCheckHost':
          need('admin', 'member');
          await onHost(
            m,
            'update-started',
            () => {
              setTimeout(() => updater.check({ manual: true }).catch(() => {}), 200);
              return null;
            },
            () => null,
            8000,
          );
          send({ type: 'update-started', host: m.host || config.id });
          break;
        case 'updateStatus':
          need('admin');
          send({ type: 'update-status', version: VERSION, installed: INSTALLED, ...updater.status, app: updater.appInfo() });
          break;
        case 'updateCheck':
          need('admin');
          send({ type: 'update-status', version: VERSION, installed: INSTALLED, ...(await updater.check({ manual: true })), app: updater.appInfo() });
          break;

        // ---------- 群組管理（只能在這台電腦本機操作） ----------
        case 'getSettings':
          need('admin');
          send({
            type: 'settings',
            name: config.name,
            group: groupInfo(),
            peers: config.peers,
            port: config.port,
            addresses: shareAddresses(),
            members: directory.list().filter((p) => !p.manual).map((p) => ({ name: p.name, address: p.addresses[0] })),
            dataDir: DATA_DIR,
            version: VERSION,
            autoUpdate: config.autoUpdate !== false,
            usb: config.usb === true,
            qualities: Object.keys(QUALITIES),
          });
          break;
        case 'setSettings': {
          need('admin');
          const patch = {};
          if (typeof m.name === 'string' && m.name.trim()) patch.name = m.name.trim().slice(0, 40);
          if (Array.isArray(m.peers)) patch.peers = m.peers.map(String).map((s) => s.trim()).filter(Boolean);
          if (typeof m.autoUpdate === 'boolean') patch.autoUpdate = m.autoUpdate;
          if (typeof m.usb === 'boolean') {
            patch.usb = m.usb;
            // 關掉：分享出去的收回來、接著的拔掉
            if (!m.usb) {
              usb.unbindAll().catch(() => {});
              for (const a of usb.attachments()) usb.detach(a.host, a.busid).catch(() => {});
            }
          }
          saveConfig(patch);
          directory.announce();
          send({ type: 'settings-ok' });
          break;
        }
        case 'createGroup': {
          need('admin');
          if (config.group) throw new Error('已經在群組裡了');
          const name = String(m.name || '').trim().slice(0, 40) || `${config.name} 的群組`;
          saveConfig({ group: { id: newGroupId(), name, secret: newSecret(), idKey: newPrivateKey() } });
          directory.announce();
          send({ type: 'group-ok', group: groupInfo() });
          break;
        }
        case 'joinGroup': {
          need('admin');
          const code = String(m.code || '').replace(/\D/g, '');
          if (code.length !== 6) throw new Error('配對碼是 6 位數字');
          const candidates = directory.pairCandidates();
          if (m.address) {
            candidates.unshift(manualPeer(String(m.address).trim(), 'manual'));
          }
          if (!candidates.length) throw new Error('區域網路上找不到其他已建立群組的電腦，請輸入那台電腦的位址');
          let joined = null;
          let lastErr = null;
          for (const c of candidates) {
            try {
              const ws2 = await openPeer(c, null, { query: 'relay=0' });
              const r = await new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error('逾時')), 6000);
                ws2.on('message', (d) => {
                  const x = JSON.parse(d.toString());
                  if (x.type === 'paired' || (x.type === 'error' && x.request === 'pair')) {
                    clearTimeout(t);
                    x.type === 'paired' ? resolve(x) : reject(new Error(x.message));
                  }
                });
                ws2.send(JSON.stringify({ type: 'pair', code, kind: 'pc', name: config.name }));
              }).finally(() => ws2.close());
              joined = r;
              break;
            } catch (e) {
              lastErr = e;
            }
          }
          if (!joined) throw new Error(lastErr?.message || '配對失敗');
          saveConfig({ group: joined.group });
          directory.announce();
          send({ type: 'group-ok', group: groupInfo() });
          break;
        }
        case 'leaveGroup':
          need('admin');
          saveConfig({ group: null, friends: [], friendShares: [], phonesPaired: 0 });
          directory.announce();
          send({ type: 'group-ok', group: null });
          break;
        case 'rotateSecret': {
          need('admin');
          needGroup();
          const secret = newSecret();
          const peers = directory.list();
          const results = await Promise.allSettled(
            peers.map((p) => peerRequest(p, config.group.secret, { type: 'setSecret', secret }, 'secret-ok', 6000)),
          );
          saveConfig({ group: { ...config.group, secret } });
          const failed = results.filter((r) => r.status === 'rejected').length;
          send({ type: 'rotate-ok', updated: peers.length - failed, failed });
          break;
        }
        case 'setSecret': {
          need('member');
          if (typeof m.secret !== 'string' || m.secret.length < 20) throw new Error('密鑰格式錯誤');
          saveConfig({ group: { ...config.group, secret: m.secret } });
          send({ type: 'secret-ok' });
          break;
        }
        case 'pairStart': {
          need('admin');
          needGroup();
          const p = startPairing();
          send({ type: 'pairing', code: p.code, expires: p.expires, addresses: shareAddresses(), port: config.port, npub: nostrPub });
          break;
        }

        // ---------- 好友管理 ----------
        case 'friendCode':
          need('admin');
          needGroup();
          send({ type: 'friend-code', code: friends.code(), pub: friends.myPub });
          break;
        case 'friendAdd': {
          need('admin', 'member');
          needGroup();
          const f = await friends.add(m.code);
          send({ type: 'friend-ok', friend: { pub: f.pub, name: f.name, status: f.status } });
          break;
        }
        case 'friendList':
          need('admin');
          send({
            type: 'friends',
            friends: friends.list().map((f) => ({ pub: f.pub, name: f.name, status: f.status, addedAt: f.addedAt })),
            shares: friends.shares().map((s) => ({ ...s, friendName: friends.find(s.friend)?.name || '' })),
          });
          break;
        case 'friendRespond': {
          need('admin');
          const f = await friends.respond(String(m.pub), !!m.accept);
          send({ type: 'friend-ok', friend: f ? { pub: f.pub, name: f.name, status: f.status } : null });
          break;
        }
        case 'friendDelete':
          need('admin');
          await friends.remove(String(m.pub));
          send({ type: 'friend-ok', friend: null });
          break;
        // 分享：模擬器或電腦螢幕在群組裡的哪台電腦，就由那台電腦保存分享、讓對方直接連過去（m.host）
        case 'friendShareCreate': {
          need('admin', 'member');
          const sh = await onHost(
            m,
            'friend-share',
            () => friends.share({ friend: String(m.friend), device: m.device, deviceName: m.deviceName, mode: m.mode, hours: m.hours }),
            (r) => r.share,
          );
          send({ type: 'friend-share', share: { ...sh, friendName: friends.find(sh.friend)?.name || '' } });
          break;
        }
        case 'friendShareDelete':
          need('admin', 'member');
          await onHost(m, 'friend-share-deleted', () => friends.unshare(String(m.id)), () => null);
          send({ type: 'friend-share-deleted', id: m.id });
          break;
        case 'sharesLocal':
          // 這台電腦保存的分享（同群組的其他電腦彙整「分享管理」用）
          need('admin', 'member');
          send({ type: 'shares-local', ...localShares() });
          break;
        case 'sharesAll': {
          // 整個群組的分享：每台電腦各自保存的都列出來
          need('admin', 'member');
          const all = [{ host: config.id, hostName: config.name, ...localShares() }];
          if (config.group && allowRelay) {
            const others = await Promise.all(
              directory.list().map((p) =>
                peerRequest(p, config.group.secret, { type: 'sharesLocal' }, 'shares-local', 5000)
                  .then(({ type: _t, ...r }) => ({ host: p.id, hostName: p.name || p.addresses[0], ...r }))
                  .catch(() => null),
              ),
            );
            all.push(...others.filter(Boolean));
          }
          send({ type: 'shares-all', hosts: all });
          break;
        }
        case 'friendsSync':
          need('member');
          friends.merge(m.friends);
          send({ type: 'friends-ok' });
          break;

        // ---------- 訪客分享（分享連結）：由模擬器所在的電腦保存 ----------
        case 'guestCreate': {
          need('admin', 'member');
          const { type: _t, ...made } = await onHost(m, 'guest', () => createGuest(m), (r) => r);
          send({ type: 'guest', ...made });
          break;
        }
        case 'guestList':
          need('admin');
          pruneGuests();
          send({ type: 'guests', guests: config.guests, addresses: shareAddresses(), port: config.port, npub: nostrPub });
          break;
        case 'guestDelete':
          need('admin', 'member');
          await onHost(m, 'guest-deleted', () => deleteGuest(String(m.id)), () => null);
          send({ type: 'guest-deleted', id: m.id });
          break;
        default:
          break;
      }
    } catch (e) {
      console.error('error', m.type, e.message);
      send({ type: 'error', request: m.type, message: String(e.message || e) });
    }
  });
  if (guest) ws._guestId = guest.id;
  ws.on('close', () => {
    clients.delete(ws);
    stopWatching();
  });
}

const bridge = new NostrBridge(relayPool, {
  resolveKey,
  onSession: (sock, { role, guest, friend }) =>
    attachClient(sock, { local: false, role, guest, friend, allowRelay: !FRIEND_ROLES.includes(role), via: 'nostr' }),
});

// 埠不能用時換下一個，並記在設定檔（下次開機直接用，手機和其他電腦記的位址才不會一直變）。
// EACCES：被 Windows 保留，馬上換；EADDRINUSE：可能是更新時舊的服務還沒關完，先等它幾秒。
const listenPorts = [...new Set([config.port, ...PORTS])];
let listenAt = 0;
let listenWaits = 0;
const listen = () => server.listen(listenPorts[listenAt], '0.0.0.0');
server.on('error', (e) => {
  const port = listenPorts[listenAt];
  if (!server.listening && e.code === 'EADDRINUSE' && listenWaits++ < 5) return setTimeout(listen, 1000);
  if (!server.listening && ['EACCES', 'EADDRINUSE'].includes(e.code) && ++listenAt < listenPorts.length) {
    console.warn(`連接埠 ${port} 不能用（${e.code}），改用 ${listenPorts[listenAt]}`);
    listenWaits = 0;
    return listen();
  }
  console.error('無法啟動伺服器:', e.message);
  process.exit(2);
});

server.once('listening', () => {
  if (listenPorts[listenAt] !== config.port) saveConfig({ port: listenPorts[listenAt] });
  directory.start();
  relayPool.start();
  friends.ensureIdentity();
  friends.startRetry();
  monitor.start();
  updater.start();
  // USB 橋接：上次留下的分享和連接都清掉；沒人在用的分享定時收回
  if (process.platform === 'win32') {
    if (config.usb === true) usb.unbindAll().then(() => usb.resetClient()).catch(() => {});
    // 執行中才打開開關的也要定時收回
    setInterval(() => {
      if (config.usb === true && usb.installed().task) usb.sweepIdle().catch(() => {});
    }, 30000).unref();
  }
  upnp?.start().then(() => console.log('UPnP:', JSON.stringify(upnp.status))).catch(() => {});
  console.log(`Easy2Link ${VERSION} 已啟動：${config.name}，port ${config.port}`);
  console.log(`群組: ${config.group ? config.group.name : '（尚未建立）'}`);
  console.log(`adb: ${ADB}`);
  console.log(`設定資料夾: ${DATA_DIR}`);
  console.log(`網路身分: ${nostrPub}`);
  for (const a of shareAddresses()) console.log(`  http://${a}:${config.port}/`);
});
listen();
