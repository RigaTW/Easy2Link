// 好友：不同群組（不同人）之間互相分享模擬器。
//
// 身分：每個群組有一把「群組身分金鑰」（group.idKey），群組內所有電腦共用。
// 好友之間的加密金鑰 = ECDH(我的身分私鑰, 對方身分公鑰)，雙方各自算出同一個值，
// 不需要交換密碼。好友碼只包含公開資訊：身分公鑰、群組名稱、群組內電腦的網路身分。
//
// 流程：B 輸入 A 的好友碼 → B 送出邀請 → A 在控制台接受 → 雙方成為好友。
// 之後 A 可以把某個模擬器分享給 B（只能觀看／可以操作、期限、隨時撤銷）。
// 只有 B 的群組（持有 B 的身分私鑰）能使用，好友碼或連結外流也沒用。
import { randomBytes } from 'node:crypto';
import { NostrClient } from './nostr.js';
import { deriveKeys, privateKeyFromSeed, publicKey, sharedSecret } from './p2pcrypto.js';

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_PENDING = 30;

export function parseFriendCode(text) {
  let u;
  try {
    u = new URL(String(text).trim());
  } catch {
    throw new Error('好友碼格式不正確');
  }
  // 舊版產生的 emuremote:// 好友碼也接受
  if (!['easy2link:', 'emuremote:'].includes(u.protocol) || u.hostname !== 'friend') throw new Error('這不是 Easy2Link 的好友碼');
  const pub = u.searchParams.get('g') || '';
  if (!HEX64.test(pub)) throw new Error('好友碼格式不正確');
  const npubs = (u.searchParams.get('n') || '').split(',').filter((x) => HEX64.test(x)).slice(0, 8);
  if (!npubs.length) throw new Error('好友碼裡沒有電腦資訊');
  return { pub, npubs, name: (u.searchParams.get('name') || '').slice(0, 40) || '朋友' };
}

export class Friends {
  /**
   * @param config 共用設定物件
   * @param deps { pool, saveConfig, myNpubs(), syncToPeers(friends) }
   */
  constructor(config, deps) {
    this.config = config;
    this.deps = deps;
    this.keyCache = new Map();
    if (!Array.isArray(config.friends)) config.friends = [];
    if (!Array.isArray(config.friendShares)) config.friendShares = [];
  }

  /** 舊群組沒有身分金鑰時，由群組密鑰推導（群組內每台電腦算出來都一樣）。 */
  ensureIdentity() {
    const g = this.config.group;
    if (g && !g.idKey) {
      g.idKey = privateKeyFromSeed(g.secret, 'emuremote/identity');
      this.deps.saveConfig();
    }
  }

  get myPub() {
    this.ensureIdentity();
    return this.config.group ? publicKey(this.config.group.idKey) : null;
  }

  code() {
    const g = this.config.group;
    if (!g) throw new Error('請先建立群組');
    return `easy2link://friend?g=${this.myPub}&n=${this.deps.myNpubs().join(',')}&name=${encodeURIComponent(g.name)}`;
  }

  secretFor(pub) {
    this.ensureIdentity();
    return 'friend:' + sharedSecret(this.config.group.idKey, pub);
  }

  keysFor(pub) {
    const cacheKey = `${this.config.group.idKey}|${pub}`;
    let k = this.keyCache.get(cacheKey);
    if (!k) this.keyCache.set(cacheKey, (k = deriveKeys(this.secretFor(pub))));
    return k;
  }

  list() {
    return this.config.friends.filter((f) => !f.removed);
  }

  find(pub) {
    return this.list().find((f) => f.pub === pub) || null;
  }

  /** Nostr 事件帶著 f（對方身分公鑰）時，判斷對方是誰、可以做什麼。 */
  resolve(kid, fpub) {
    if (!this.config.group || !HEX64.test(fpub || '') || fpub === this.myPub) return null;
    let keys;
    try {
      keys = this.keysFor(fpub);
    } catch {
      return null;
    }
    if (keys.kid !== kid) return null;
    const f = this.find(fpub);
    const role = !f ? 'stranger' : f.status === 'friend' ? 'friend' : 'pending';
    return { keys, role, friend: f || { pub: fpub } };
  }

  _upsert(entry) {
    const i = this.config.friends.findIndex((f) => f.pub === entry.pub);
    const next = { ...(i >= 0 ? this.config.friends[i] : {}), ...entry, removed: false, updatedAt: Date.now() };
    if (i >= 0) this.config.friends[i] = next;
    else this.config.friends.push(next);
    this._changed();
    return next;
  }

  _changed() {
    this.deps.saveConfig();
    this.deps.syncToPeers?.(this.config.friends);
  }

  /** 群組內其他電腦傳來的好友清單：每一筆以較新的為準（刪除也會同步）。 */
  merge(incoming) {
    if (!Array.isArray(incoming)) return;
    let changed = false;
    for (const f of incoming) {
      if (!f || !HEX64.test(f.pub || '')) continue;
      const i = this.config.friends.findIndex((x) => x.pub === f.pub);
      if (i < 0) this.config.friends.push(f);
      else if ((f.updatedAt || 0) > (this.config.friends[i].updatedAt || 0)) this.config.friends[i] = f;
      else continue;
      changed = true;
    }
    if (changed) this.deps.saveConfig();
  }

  /** 經由 Nostr 連到好友的電腦（依序試好友的每台電腦）。 */
  open(friend, npub, opts = {}) {
    return new NostrClient(this.deps.pool, npub, this.secretFor(friend.pub), { tags: [['f', this.myPub]], ...opts });
  }

  async request(friend, msg, expect, { timeout = 12000, npubs = friend.npubs } = {}) {
    let lastErr = new Error('朋友的電腦目前連不到（可能沒開機）');
    const attempts = (npubs || []).map(
      (npub) =>
        new Promise((resolve, reject) => {
          const c = this.open(friend, npub);
          const t = setTimeout(() => {
            c.close();
            reject(lastErr);
          }, timeout);
          c.on('message', (d) => {
            const m = JSON.parse(d.toString());
            if (m.type === expect || (m.type === 'error' && m.request === msg.type)) {
              clearTimeout(t);
              // 先決定結果再關閉（關閉事件是同步觸發的，順序反了會被誤判成失敗）
              m.type === 'error' ? reject((lastErr = new Error(m.message))) : resolve({ ...m, npub });
              c.close();
            }
          });
          c.once('close', (code) => {
            clearTimeout(t);
            if (code === 4001 || code === 4003) reject((lastErr = new Error('對方已經不是你的好友，或已撤銷')));
            else reject(lastErr);
          });
          c.send(JSON.stringify(msg));
        }),
    );
    if (!attempts.length) throw lastErr;
    return Promise.any(attempts).catch(() => {
      throw lastErr;
    });
  }

  myIntro() {
    return { name: this.config.group.name, npubs: this.deps.myNpubs() };
  }

  /** 輸入朋友的好友碼：記下來並送出邀請。 */
  async add(codeText) {
    if (!this.config.group) throw new Error('請先建立群組');
    const c = parseFriendCode(codeText);
    if (c.pub === this.myPub) throw new Error('這是你自己的好友碼');
    const existing = this.find(c.pub);
    const f = this._upsert({
      pub: c.pub,
      name: c.name,
      npubs: c.npubs,
      status: existing?.status === 'friend' ? 'friend' : existing?.status === 'pending-in' ? 'friend' : 'pending-out',
      addedAt: existing?.addedAt || Date.now(),
    });
    // 對方之前已經邀請過我們 → 直接成為好友，並通知對方
    const type = f.status === 'friend' ? 'friendAccept' : 'friendRequest';
    try {
      const r = await this.request(f, { type, ...this.myIntro() }, 'friend-status');
      this._applyStatus(f.pub, r);
    } catch (e) {
      // 對方電腦沒開也沒關係，之後會自動重送
      console.log(`好友邀請暫時送不到「${f.name}」：${e.message}`);
    }
    return this.find(c.pub);
  }

  _applyStatus(pub, r) {
    const f = this.find(pub);
    if (!f) return;
    const patch = { pub };
    if (typeof r.name === 'string' && r.name) patch.name = r.name.slice(0, 40);
    if (Array.isArray(r.npubs)) patch.npubs = r.npubs.filter((x) => HEX64.test(x)).slice(0, 8);
    if (r.status === 'friend' && f.status !== 'friend') patch.status = 'friend';
    if (Object.keys(patch).length > 1) this._upsert(patch);
  }

  /** 接受或拒絕別人送來的邀請。 */
  async respond(pub, accept) {
    const f = this.find(pub);
    if (!f) throw new Error('找不到這個邀請');
    if (!accept) return this.remove(pub);
    this._upsert({ pub, status: 'friend' });
    try {
      const r = await this.request(f, { type: 'friendAccept', ...this.myIntro() }, 'friend-status');
      this._applyStatus(pub, r);
    } catch (e) {
      console.log(`通知「${f.name}」接受邀請失敗，之後對方重送時會自動完成：${e.message}`);
    }
    return this.find(pub);
  }

  /** 刪除好友：同時撤銷分享給他的所有模擬器。 */
  async remove(pub) {
    const f = this.find(pub);
    if (!f) return;
    const i = this.config.friends.findIndex((x) => x.pub === pub);
    this.config.friends[i] = { pub, removed: true, updatedAt: Date.now() };
    this.config.friendShares = this.config.friendShares.filter((s) => s.friend !== pub);
    this._changed();
    this.deps.onRevoked?.(pub, null);
    this.request(f, { type: 'friendRemove' }, 'friend-status', { timeout: 8000 }).catch(() => {});
  }

  /** 對方（經由 Nostr）送來的好友相關訊息。回傳要回覆的內容。 */
  handle(role, friendRef, m) {
    const pub = friendRef.pub;
    const intro = {
      name: typeof m.name === 'string' ? m.name.slice(0, 40) : undefined,
      npubs: Array.isArray(m.npubs) ? m.npubs.filter((x) => HEX64.test(x)).slice(0, 8) : undefined,
    };
    const f = this.find(pub);
    switch (m.type) {
      case 'friendRequest':
        if (f?.status === 'friend') {
          this._upsert({ pub, ...clean(intro) });
          return { type: 'friend-status', status: 'friend', ...this.myIntro() };
        }
        if (f?.status === 'pending-out') {
          // 雙方都加了對方 → 直接成為好友
          this._upsert({ pub, status: 'friend', ...clean(intro) });
          return { type: 'friend-status', status: 'friend', ...this.myIntro() };
        }
        if (!f && this.list().filter((x) => x.status === 'pending-in').length >= MAX_PENDING) {
          throw new Error('對方的好友邀請太多，請稍後再試');
        }
        if (!intro.npubs?.length) throw new Error('邀請缺少電腦資訊');
        this._upsert({ pub, name: intro.name || '朋友', npubs: intro.npubs, status: 'pending-in', addedAt: f?.addedAt || Date.now() });
        console.log(`收到好友邀請：「${intro.name}」`);
        return { type: 'friend-status', status: 'pending' };
      case 'friendAccept':
        if (!f) throw new Error('沒有邀請過');
        if (f.status === 'pending-in') return { type: 'friend-status', status: 'pending' }; // 要由這邊的人接受
        this._upsert({ pub, status: 'friend', ...clean(intro) });
        return { type: 'friend-status', status: 'friend', ...this.myIntro() };
      case 'friendRemove':
        if (f) {
          const i = this.config.friends.findIndex((x) => x.pub === pub);
          this.config.friends[i] = { pub, removed: true, updatedAt: Date.now() };
          this.config.friendShares = this.config.friendShares.filter((s) => s.friend !== pub);
          this._changed();
          this.deps.onRevoked?.(pub, null);
        }
        return { type: 'friend-status', status: 'removed' };
      default:
        throw new Error('沒有權限');
    }
  }

  /** 對方還沒回應的邀請，定期重送（對方電腦之前沒開機的情況）。 */
  startRetry() {
    const run = async () => {
      if (!this.config.group) return;
      for (const f of this.list().filter((x) => x.status === 'pending-out')) {
        try {
          const r = await this.request(f, { type: 'friendRequest', ...this.myIntro() }, 'friend-status');
          this._applyStatus(f.pub, r);
        } catch {}
      }
    };
    setTimeout(run, 15_000);
    this.retryTimer = setInterval(run, 10 * 60_000);
  }

  // ---------- 分享給好友 ----------
  shares(pub) {
    const now = Date.now();
    return this.config.friendShares.filter((s) => (!pub || s.friend === pub) && (!s.expires || s.expires > now));
  }

  share({ friend, device, deviceName, mode, hours }) {
    const f = this.find(friend);
    if (!f || f.status !== 'friend') throw new Error('對方還不是你的好友（要等對方接受邀請）');
    // 同一個模擬器重複分享給同一個人：更新權限與期限
    this.config.friendShares = this.config.friendShares.filter((s) => !(s.friend === friend && s.device === device));
    const s = {
      id: randomBytes(4).toString('hex'),
      friend,
      device: String(device),
      deviceName: String(deviceName || ''),
      mode: mode === 'control' ? 'control' : 'view',
      expires: Number(hours) > 0 ? Date.now() + Number(hours) * 3600_000 : null,
      createdAt: Date.now(),
    };
    this.config.friendShares.push(s);
    this.deps.saveConfig();
    return s;
  }

  unshare(id) {
    const s = this.config.friendShares.find((x) => x.id === id);
    this.config.friendShares = this.config.friendShares.filter((x) => x.id !== id);
    this.deps.saveConfig();
    if (s) this.deps.onRevoked?.(s.friend, s.device);
    return s;
  }

  /** 查詢所有好友分享給我們的模擬器（每個好友的每台電腦）。 */
  async friendHosts() {
    const friends = this.list().filter((f) => f.status === 'friend');
    const out = await Promise.all(
      friends.map(async (f) => {
        const results = await Promise.allSettled(
          (f.npubs || []).map((npub) => this.request(f, { type: 'list' }, 'hosts', { timeout: 10000, npubs: [npub] })),
        );
        const hosts = [];
        for (const r of results) {
          if (r.status !== 'fulfilled') continue;
          for (const h of r.value.hosts || []) {
            if (!h.devices?.length) continue;
            hosts.push({
              id: `friend:${f.pub}:${r.value.npub}`,
              name: h.name,
              friend: { pub: f.pub, name: f.name },
              devices: h.devices,
            });
          }
        }
        if (hosts.length) return hosts;
        const anyOk = results.some((r) => r.status === 'fulfilled');
        return [
          {
            id: `friend:${f.pub}`,
            name: f.name,
            friend: { pub: f.pub, name: f.name },
            devices: [],
            error: anyOk ? null : '朋友的電腦目前連不到（可能沒開機）',
            empty: anyOk,
          },
        ];
      }),
    );
    return out.flat();
  }
}

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
