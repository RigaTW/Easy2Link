// 掛機監控：定期檢查有開啟監控的模擬器，出狀況時發通知（手機、控制台）。
// 只讀取狀態（模擬器清單、前景程式、截圖），不會操作遊戲；
// 除非使用者打開「自動重開遊戲」，才會在遊戲掉回桌面時重新啟動遊戲；
// 或打開「HP 過低自動回村」，才會在血量低於設定值時按一下使用者指定的回村按鈕。
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { adbS } from './adb.js';
import { DATA_DIR } from './config.js';
import { discover, resolveSerial, setPower } from './emulators.js';
import { screencap, screencapRaw, shrink, snapshotJpeg } from './thumb.js';
import { downscale, encodeJpeg } from './jpeg.js';
import { DEFAULT_RECTS, cleanRect, readHp, readStats } from './gamestat.js';
import { DEFAULT_WORDS, SAMPLES_DIR, matchWords, ocrPng, ocrStatus, parseWords, saveSample } from './screen.js';

const NET_GRACE = 2 * 60_000; // 遊戲沒有任何對外連線超過這麼久才通知（換伺服器、重連時會短暫斷開）

/** 遊戲的 Linux uid（每個 App 一個），用來找它自己的網路連線。 */
const uidCache = new Map();
async function appUid(serial, pkg) {
  const key = `${serial}|${pkg}`;
  if (!uidCache.has(key)) {
    const out = await adbS(serial, ['shell', `cmd package list packages -U ${pkg}`], { timeout: 10000 });
    const m = new RegExp(`package:${pkg.replace(/\./g, '\\.')} uid:(\\d+)`).exec(out);
    if (!m) return null;
    uidCache.set(key, Number(m[1]));
  }
  return uidCache.get(key);
}

/**
 * 遊戲目前連到外面（不是本機）的 TCP 連線，回傳對方的連接埠清單。
 * 遊戲和伺服器斷線時，這些連線會消失，畫面卻可能還停在原地。
 */
export async function gameConnections(serial, pkg) {
  const uid = await appUid(serial, pkg);
  if (uid == null) return null;
  const out = await adbS(serial, ['shell', 'cat /proc/net/tcp /proc/net/tcp6 2>/dev/null'], { timeout: 10000 });
  const ports = [];
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/);
    // sl local rem st ... uid：st 01＝已連線
    if (f.length < 8 || f[3] !== '01' || Number(f[7]) !== uid) continue;
    const rem = f[2].split(':')[0];
    if (/^(0100007F|0{24}0100007F|0{32}0*1)$/i.test(rem) || /^0{16}FFFF00000100007F$/i.test(rem)) continue; // 本機
    ports.push(parseInt(f[2].split(':')[1], 16));
  }
  return ports;
}

const INTERVAL = 60_000;
const OFFLINE_GRACE = 3 * 60_000; // 執行中但 adb 連不上超過這麼久才通知
const HISTORY_FILE = path.join(DATA_DIR, 'alerts.json');
const HISTORY_MAX = 100;
const LAUNCHER = /launcher|\.home\b|systemui/i;

export const ALERT_TEXT = {
  stopped: '模擬器被關掉了',
  offline: '模擬器沒有回應',
  gameExit: '遊戲掉回桌面',
  netDown: '遊戲連線中斷',
  screenDc: '畫面顯示斷線',
  screenDeath: '畫面顯示角色死亡',
  frozen: '畫面停住不動',
  recovered: '已恢復正常',
  relaunched: '已自動重開遊戲',
  relaunchFailed: '自動重開遊戲失敗',
  hpReturn: 'HP 過低，已按回村',
  test: '收到這則代表通知設定正確',
};

/**
 * 每個畫面（display）最上層的程式套件名稱，第 0 個畫面排第一。
 * MuMu（Android 15）會把程式開在第二個畫面，所以要全部看。
 */
export async function resumedPackages(serial) {
  await learnHome(serial);
  const out = await adbS(serial, ['shell', "dumpsys activity activities | grep -E '^ *Display #|topResumedActivity|ResumedActivity:'"], { timeout: 10000 });
  const byDisplay = [];
  let display = null;
  for (const line of out.split(/\r?\n/)) {
    const d = /Display #(\d+)/.exec(line);
    if (d) {
      display = Number(d[1]);
      continue;
    }
    const m = /u\d+ ([A-Za-z0-9_.]+)\//.exec(line);
    if (m) byDisplay.push({ display, pkg: m[1] });
  }
  byDisplay.sort((a, b) => (a.display === 0 ? -1 : 0) - (b.display === 0 ? -1 : 0));
  return [...new Set(byDisplay.map((x) => x.pkg))];
}

/** 目前在玩的遊戲：最上層不是桌面的程式（第 0 個畫面優先）。 */
export async function foregroundPackage(serial) {
  const pkgs = await resumedPackages(serial);
  return pkgs.find((p) => !isLauncher(p)) || pkgs[0] || null;
}

const HOME_PKGS = new Set();
const homeChecked = new Set();
export const isLauncher = (pkg) => !pkg || LAUNCHER.test(pkg) || HOME_PKGS.has(pkg);

/** 問 Android 桌面程式是哪一個（例如 MuMu 的 app.lawnchair），每台只問一次。 */
async function learnHome(serial) {
  if (homeChecked.has(serial)) return;
  try {
    const out = await adbS(serial, ['shell', 'cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME'], { timeout: 10000 });
    for (const line of out.split('\n')) {
      const m = /^([A-Za-z0-9_.]+)\//.exec(line.trim());
      if (m) HOME_PKGS.add(m[1]);
    }
    homeChecked.add(serial);
  } catch {}
}

/** 啟動遊戲（等同在桌面點遊戲圖示）。 */
export async function launchPackage(serial, pkg) {
  if (!/^[A-Za-z0-9_.]+$/.test(pkg || '')) throw new Error('沒有設定要啟動的遊戲');
  const out = await adbS(serial, ['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], { timeout: 20000 });
  if (/No activities found|monkey aborted/i.test(out)) throw new Error(`模擬器裡找不到 ${pkg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Monitor {
  /**
   * config.monitor：{ [模擬器 id]: { enabled, pkg, frozenMin, autoRelaunch } }
   * onAlert(alert)：有新通知時呼叫（由 server 轉給手機與控制台）
   */
  constructor(config, { saveConfig, onAlert, onSnapshot }) {
    this.config = config;
    this.saveConfig = saveConfig;
    this.onAlert = onAlert;
    this.onSnapshot = onSnapshot; // 定時截圖（不算通知、不存紀錄）
    this.state = new Map(); // id → { problem, since, hash, hashSince, offlineSince, pkgSeen }
    this.expectedOff = new Map(); // id → 時間（使用者自己用 Easy2Link 關掉的，不通知）
    this.game = new Map(); // id → 讀到的遊戲數值 { lv, exp, expAt, hp, hpAt, ... }
    this.history = [];
    try {
      if (existsSync(HISTORY_FILE)) this.history = JSON.parse(readFileSync(HISTORY_FILE, 'utf8')).slice(-HISTORY_MAX);
    } catch {}
  }

  get settings() {
    if (!this.config.monitor || typeof this.config.monitor !== 'object') this.config.monitor = {};
    return this.config.monitor;
  }

  start() {
    this.timer = setInterval(() => this.tick().catch((e) => console.warn('監控錯誤:', e.message)), INTERVAL);
    setTimeout(() => this.tick().catch(() => {}), 15_000);
    setTimeout(() => this._hpLoop(), 10_000);
    setTimeout(() => this._statsLoop(), 20_000);
  }

  /** 使用者用 Easy2Link 關機或重開：接下來幾分鐘不要通知「被關掉」。 */
  expectOff(id) {
    this.expectedOff.set(id, Date.now());
  }

  /** 每台模擬器目前的監控設定與狀態（給控制台與手機顯示）。 */
  list() {
    const out = {};
    for (const [id, s] of Object.entries(this.settings)) {
      const st = this.state.get(id);
      const g = this.game.get(id);
      out[id] = { ...s, problem: st?.problem || null, since: st?.since || null, game: g ? { lv: g.lv ?? null, exp: g.exp ?? null, expAt: g.expAt || null, rate: g.rate ?? null, hp: g.hp ?? null, hpAt: g.hpAt || null } : null };
    }
    return out;
  }

  /** 預設關鍵字與這台電腦能不能做畫面辨識（給設定畫面顯示）。 */
  screenInfo() {
    return { defaults: { death: DEFAULT_WORDS.death.join('、'), dc: DEFAULT_WORDS.dc.join('、') }, unavailable: ocrStatus() || null, dir: SAMPLES_DIR };
  }

  /** 使用者按「存成範例」：截目前的畫面、讀出上面的字，存到範例資料夾。 */
  async saveSample(id, label) {
    const serial = await resolveSerial(this.config, id);
    const png = await screencap(serial);
    const lines = (await ocrPng(png)) || [];
    const s = this.settings[id] || {};
    const match = matchWords(lines, this._words(s));
    const devices = await discover(this.config).catch(() => []);
    const name = devices.find((x) => x.id === id)?.name || id;
    const tag = { death: '死亡', dc: '斷線', normal: '正常' }[label] || '其他';
    const dir = saveSample(name, `手動_${tag}`, [png], { lines, match });
    const img = await shrink(png, 360, 60).catch(() => null);
    return { dir, lines, match, img, unavailable: ocrStatus() || null };
  }

  _words(s) {
    return { death: parseWords(s.deathWords, DEFAULT_WORDS.death), dc: parseWords(s.dcWords, DEFAULT_WORDS.dc) };
  }

  /** 開關監控。開啟時記下目前前景的遊戲，之後用來判斷「遊戲掉回桌面」。 */
  async set(id, patch) {
    const prev = this.settings[id] || {};
    const next = { frozenMin: 10, autoRelaunch: false, ...prev };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (Number.isFinite(Number(patch.frozenMin))) next.frozenMin = Math.max(0, Math.min(120, Number(patch.frozenMin)));
    if (typeof patch.autoRelaunch === 'boolean') next.autoRelaunch = patch.autoRelaunch;
    // 定時截圖傳到手機（分鐘，0＝不傳）；遊戲連線中斷偵測（預設開）
    if (Number.isFinite(Number(patch.snapMin))) next.snapMin = [0, 15, 30, 60, 120].includes(Number(patch.snapMin)) ? Number(patch.snapMin) : 30;
    if (typeof patch.netCheck === 'boolean') next.netCheck = patch.netCheck;
    // 畫面辨識（讀畫面上的字找「死亡」「斷線」）；關鍵字留空＝用預設
    if (typeof patch.screenCheck === 'boolean') next.screenCheck = patch.screenCheck;
    if (typeof patch.deathWords === 'string') next.deathWords = patch.deathWords.slice(0, 500);
    if (typeof patch.dcWords === 'string') next.dcWords = patch.dcWords.slice(0, 500);
    // 遊戲數值：讀等級／經驗值（每分鐘）、HP 低於幾 % 時按回村（每秒讀血條）
    if (typeof patch.stats === 'boolean') next.stats = patch.stats;
    if (Number.isFinite(Number(patch.hpPct))) next.hpPct = Math.max(5, Math.min(90, Math.round(Number(patch.hpPct))));
    if (patch.tap === null) next.tap = null;
    else if (patch.tap && typeof patch.tap === 'object') {
      const x = Number(patch.tap.x);
      const y = Number(patch.tap.y);
      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) next.tap = { x: Math.round(x * 100000) / 100000, y: Math.round(y * 100000) / 100000 };
    }
    if (patch.rects && typeof patch.rects === 'object') next.rects = this._rects({ rects: patch.rects });
    if (typeof patch.hpGuard === 'boolean') {
      if (patch.hpGuard && !next.tap) throw new Error('請先在校準畫面點一下回村按鈕的位置');
      next.hpGuard = patch.hpGuard;
    }
    if (typeof patch.pkg === 'string') next.pkg = /^[A-Za-z0-9_.]+$/.test(patch.pkg) ? patch.pkg : null;
    if (next.enabled && (patch.enabled === true || patch.capture) && typeof patch.pkg !== 'string') {
      // 開啟時抓目前前景的遊戲（在桌面的話就沿用之前記下的）
      try {
        const pkg = await foregroundPackage(await resolveSerial(this.config, id));
        if (!isLauncher(pkg)) next.pkg = pkg;
      } catch {}
    }
    this.settings[id] = next;
    this.state.delete(id);
    const g = this.game.get(id);
    if (g) Object.assign(g, { low: 0, taps: 0, armed: true });
    this.saveConfig();
    return next;
  }

  async launchGame(id, pkg) {
    const p = pkg || this.settings[id]?.pkg;
    if (!p) throw new Error('還不知道要開哪個遊戲：請先在遊戲畫面時開啟監控');
    await launchPackage(await resolveSerial(this.config, id), p);
  }

  /** 送一則測試通知（確認手機收得到）。 */
  test() {
    this._emit('', '測試通知', 'test');
  }

  clearHistory() {
    this.history = [];
    try {
      writeFileSync(HISTORY_FILE, '[]', 'utf8');
    } catch {}
  }

  _emit(id, name, kind, extra = {}) {
    const a = { id: randomBytes(6).toString('hex'), t: Date.now(), device: id, name, kind, text: ALERT_TEXT[kind] || kind, ...extra };
    this.history.push(a);
    if (this.history.length > HISTORY_MAX) this.history.splice(0, this.history.length - HISTORY_MAX);
    try {
      writeFileSync(HISTORY_FILE, JSON.stringify(this.history), 'utf8');
    } catch {}
    console.log(`通知：${name} ${a.text}`);
    try {
      this.onAlert(a);
    } catch (e) {
      console.warn('送出通知失敗:', e.message);
    }
  }

  /** 使用者設定的框（沒設定的用天堂M 的預設位置）。 */
  _rects(s) {
    const r = s?.rects || {};
    return { hp: cleanRect(r.hp, DEFAULT_RECTS.hp), lv: cleanRect(r.lv, DEFAULT_RECTS.lv), exp: cleanRect(r.exp, DEFAULT_RECTS.exp) };
  }

  _g(id) {
    if (!this.game.has(id)) this.game.set(id, { low: 0, taps: 0, armed: true });
    return this.game.get(id);
  }

  /**
   * 校準畫面：截目前的畫面（給使用者框位置），並用傳來的框（沒傳就用已存的）讀一次，讓使用者確認讀得對不對。
   */
  async calibrate(id, rects) {
    const { raw } = await this._grab(id);
    const r = this._rects(rects ? { rects } : this.settings[id]);
    const hp = readHp(raw, r.hp);
    const st = await readStats(raw, r);
    const dw = Math.min(960, raw.w);
    const dh = Math.max(1, Math.round((raw.h * dw) / raw.w));
    const img = encodeJpeg(downscale(raw.data, raw.w, raw.h, dw, dh, 4, raw.offset), dw, dh, 70).toString('base64');
    return { img, w: raw.w, h: raw.h, rects: r, defaults: DEFAULT_RECTS, hp, lv: st?.lv ?? null, exp: st?.exp ?? null, lines: st?.lines || [], unavailable: ocrStatus() || null };
  }

  /** 使用者在校準畫面按「試按一次」：按一下指定的位置（確認是回村按鈕）。 */
  async tapTest(id, tap) {
    const t = tap || this.settings[id]?.tap;
    if (!t) throw new Error('請先在畫面上點一下回村按鈕的位置');
    const { serial, raw } = await this._grab(id);
    await this._tap(serial, raw, t);
  }

  async _grab(id) {
    const serial = await resolveSerial(this.config, id);
    return { serial, raw: await screencapRaw(serial) };
  }

  async _tap(serial, raw, t) {
    const x = Math.round(Math.max(0, Math.min(1, t.x)) * (raw.w - 1));
    const y = Math.round(Math.max(0, Math.min(1, t.y)) * (raw.h - 1));
    // 不用 input tap：它的按下和放開在同一瞬間，遊戲（每一幀才看一次手指）常常收不到。
    // 用原地 swipe 按住 150ms 再放開，跟真的手指點一下一樣
    await adbS(serial, ['shell', 'input', 'swipe', String(x), String(y), String(x), String(y), '150'], { timeout: 8000 });
  }

  /** 每秒讀一次有開「HP 過低自動回村」的模擬器的血條。 */
  async _hpLoop() {
    let n = 0;
    try {
      for (const [id, s] of Object.entries(this.settings)) {
        if (!s.hpGuard || !s.tap) continue;
        n++;
        await this._hpCheck(id, s).catch((e) => console.warn('讀取血量失敗', id, e.message));
      }
    } finally {
      setTimeout(() => this._hpLoop(), n ? 1000 : 5000);
    }
  }

  async _hpCheck(id, s) {
    const g = this._g(id);
    const now = Date.now();
    if (g.errUntil > now) return;
    let serial;
    let raw;
    try {
      ({ serial, raw } = await this._grab(id));
    } catch {
      g.errUntil = now + 30_000; // 模擬器沒開或截不到圖：等一下再試
      g.hp = null;
      return;
    }
    const hp = readHp(raw, this._rects(s).hp);
    g.hp = hp;
    if (hp == null) {
      g.low = 0; // 看不到血條（選單擋住、讀取中、死亡）：不動作
      if (g.taps) g.gone = true; // 按了之後畫面換掉（傳送的讀取畫面）＝大概已經回村
      return;
    }
    g.hpAt = now;
    const pct = s.hpPct ?? 30;
    // 血量回到設定值以上一段（回村後補血）才再次啟動，避免在村莊裡一直按
    if (hp >= Math.min(95, pct + 15)) Object.assign(g, { armed: true, taps: 0 });
    g.low = hp < pct ? g.low + 1 : 0;
    if (g.low < 2 || !g.armed) return; // 連續兩次都低於設定值才算（避免讀錯一次就按）
    if (g.taps === 0) {
      await this._tap(serial, raw, s.tap);
      Object.assign(g, { taps: 1, lastTap: now, tapHp: hp, gone: false });
      this._emit(id, await this._name(id), 'hpReturn', { text: `HP ${hp}%，已按回村`, hp });
    } else if (g.gone) {
      g.armed = false; // 按了之後有換畫面：當作已經回村，等血量回來才會再動作
    } else if (now - g.lastTap >= 5000) {
      // 按了 5 秒血還是低、畫面也沒換＝沒有回到村莊（沒按到或被打斷），再按一次；最多按 3 次
      await this._tap(serial, raw, s.tap);
      Object.assign(g, { taps: g.taps + 1, lastTap: now });
      if (g.taps >= 3) g.armed = false;
    }
  }

  async _name(id) {
    return (await discover(this.config).catch(() => [])).find((x) => x.id === id)?.name || id;
  }

  /** 每分鐘讀一次有開「讀取等級／經驗值」的模擬器。 */
  async _statsLoop() {
    try {
      for (const [id, s] of Object.entries(this.settings)) {
        if (!s.stats) continue;
        await this._statsCheck(id, s).catch((e) => console.warn('讀取等級經驗失敗', id, e.message));
      }
    } finally {
      setTimeout(() => this._statsLoop(), 60_000);
    }
  }

  async _statsCheck(id, s) {
    const { raw } = await this._grab(id).catch(() => ({}));
    if (!raw) return;
    const r = await readStats(raw, this._rects(s));
    if (!r || (r.lv == null && r.exp == null)) return;
    const g = this._g(id);
    const now = Date.now();
    // 等級很少變：和現在不同時要連續兩次讀到一樣的才換（避免讀錯一次就跳）
    if (r.lv != null && r.lv !== g.lv) {
      if (g.lv == null || g.lvNext === r.lv) g.lv = r.lv;
      else g.lvNext = r.lv;
    }
    if (r.exp != null) {
      g.exp = r.exp;
      g.expAt = now;
      // 每小時漲多少：和大約一小時內、同一個等級最早的紀錄比
      // 經驗值變少（死亡扣經驗）或升級：重新算
      g.hist = [...(g.hist || []).filter((h) => now - h.t <= 60 * 60_000 && h.lv === g.lv && h.exp <= Number(r.exp)), { t: now, lv: g.lv, exp: Number(r.exp) }];
      const first = g.hist[0];
      const mins = (now - first.t) / 60_000;
      g.rate = mins >= 10 ? Math.round(((Number(r.exp) - first.exp) / mins) * 60 * 10000) / 10000 : null;
    }
  }

  async tick() {
    const watched = Object.entries(this.settings).filter(([, s]) => s.enabled);
    if (!watched.length || this.busy) return;
    this.busy = true;
    try {
      const devices = await discover(this.config);
      for (const [id, s] of watched) {
        const d = devices.find((x) => x.id === id);
        if (!d) continue;
        await this._check(id, s, d).catch((e) => console.warn('監控檢查失敗', id, e.message));
      }
    } finally {
      this.busy = false;
    }
  }

  async _check(id, s, d) {
    const st = this.state.get(id) || {};
    this.state.set(id, st);
    const now = Date.now();
    let problem = null;

    if (!d.running && !d.starting) {
      const off = this.expectedOff.get(id);
      if (off && now - off < 10 * 60_000) {
        st.problem = null;
        return; // 使用者自己關的
      }
      problem = 'stopped';
    } else if (!d.online) {
      if (!st.offlineSince) st.offlineSince = now;
      if (now - st.offlineSince > OFFLINE_GRACE) problem = 'offline';
    } else {
      st.offlineSince = null;
      const serial = await resolveSerial(this.config, id);
      // 遊戲不在任何畫面的最上層，而且主畫面是桌面＝遊戲掉了
      const pkgs = await resumedPackages(serial).catch(() => null);
      if (pkgs && pkgs.length && s.pkg && !pkgs.includes(s.pkg) && isLauncher(pkgs[0])) problem = 'gameExit';
      // 遊戲還開著，但連到伺服器的連線全部消失＝斷線（之前要看過遊戲有連線，避免不用 TCP 的遊戲誤報）
      if (!problem && s.pkg && s.netCheck !== false && pkgs?.includes(s.pkg)) {
        const ports = await gameConnections(serial, s.pkg).catch(() => null);
        // 遊戲伺服器通常不是網頁連接埠（80／443）；看過這種連線後就只看它，網頁連線（廣告、統計）不算
        const game = ports?.filter((x) => x !== 80 && x !== 443) || [];
        if (game.length) st.netGame = true;
        const n = ports == null ? null : st.netGame ? game.length : ports.length;
        if (n > 0) {
          st.netSeen = true;
          st.netZeroSince = null;
        } else if (n === 0 && st.netSeen) {
          if (!st.netZeroSince) st.netZeroSince = now;
          if (now - st.netZeroSince >= NET_GRACE) problem = 'netDown';
        }
      }
      // 截一張圖：給「畫面不動」比對、畫面辨識，也留最近幾張當出事時的證據
      const png = await screencap(serial).catch(() => null);
      if (png) {
        st.recent = [...(st.recent || []), png].slice(-3);
      }
      const ingame = s.pkg && pkgs?.includes(s.pkg);
      if (!problem && png && s.screenCheck !== false && ingame) {
        const lines = await ocrPng(png);
        const hit = lines ? matchWords(lines, this._words(s)) : null;
        st.lastLines = lines;
        // 最近三次檢查裡有兩次看到同一類關鍵字才算：避免聊天訊息一閃而過，也容忍文字辨識偶爾漏看
        if (lines) st.ocrHits = [...(st.ocrHits || []), hit].slice(-3);
        if (hit) st.lastHit = { ...hit };
        const kind = ['dc', 'death'].find((k) => (st.ocrHits || []).filter((h) => h?.kind === k).length >= 2);
        if (kind) {
          problem = kind === 'death' ? 'screenDeath' : 'screenDc';
          st.match = st.ocrHits.findLast((h) => h?.kind === kind);
        }
      } else if (!problem) {
        st.ocrHits = [];
      }
      if (!problem && s.frozenMin > 0) {
        const h = png ? createHash('sha1').update(png).digest('hex') : null;
        if (h && h === st.hash) {
          if (now - st.hashSince >= s.frozenMin * 60_000) problem = 'frozen';
        } else if (h) {
          st.hash = h;
          st.hashSince = now;
        }
      }
    }

    if (d.online && s.snapMin > 0 && now - (st.lastSnap || 0) >= s.snapMin * 60_000 - 5000) {
      st.lastSnap = now;
      await this._snapshot(id, d, problem);
    }

    if (problem === st.problem) return;
    const was = st.problem;
    st.problem = problem;
    st.since = problem ? now : null;
    if (problem) {
      const extra = { pkg: s.pkg || null };
      if (problem.startsWith('screen') && st.match) {
        extra.text = `${ALERT_TEXT[problem]}（畫面上有「${st.match.word}」）`;
        extra.match = st.match;
      }
      this._emit(id, d.name, problem, extra);
      this._evidence(id, d, problem, st, extra);
      if (s.autoRelaunch) await this._recover(id, s, d, problem);
    } else if (was) {
      this._emit(id, d.name, 'recovered');
    }
  }

  /** 出事時把最近幾張截圖存成範例（之後拿來調整辨識），畫面辨識的通知另外傳一張圖到手機。 */
  async _evidence(id, d, problem, st, extra) {
    try {
      const pngs = st.recent?.length ? st.recent : [];
      if (pngs.length) saveSample(d.name, problem, pngs, { alert: extra.text || ALERT_TEXT[problem], lines: st.lastLines || null, match: st.match || null });
    } catch (e) {
      console.warn('存證失敗', id, e.message);
    }
    if (problem.startsWith('screen') && st.recent?.length && this.onSnapshot) {
      try {
        const png = st.recent[st.recent.length - 1];
        let img = await shrink(png, 360, 50);
        if (img.length > 20000) img = await shrink(png, 300, 40);
        this.onSnapshot({ id: randomBytes(6).toString('hex'), t: Date.now(), device: id, name: d.name, kind: 'snapshot', text: extra.text || ALERT_TEXT[problem], img });
      } catch {}
    }
  }

  /** 截一張小圖傳到手機（通知欄只留每台最新的一張）。 */
  async _snapshot(id, d, problem) {
    try {
      // 經過公共中繼站的訊息上限約 32KB（加密後會再變大），所以圖片要壓在 20KB 以內
      const serial = await resolveSerial(this.config, id);
      let img = await snapshotJpeg(serial, 360, 50);
      if (img.length > 20000) img = await snapshotJpeg(serial, 300, 40);
      this.onSnapshot?.({ id: randomBytes(6).toString('hex'), t: Date.now(), device: id, name: d.name, kind: 'snapshot', text: problem ? `定時截圖（${ALERT_TEXT[problem]}）` : '定時截圖', img });
    } catch (e) {
      console.warn('定時截圖失敗', id, e.message);
    }
  }

  /** 自動重開遊戲：模擬器關了就開機，遊戲掉了就重開遊戲。 */
  async _recover(id, s, d, problem) {
    if (!s.pkg || (problem !== 'gameExit' && problem !== 'stopped')) return;
    try {
      if (problem === 'stopped') {
        await setPower(this.config, id, true);
        let ok = false;
        for (let i = 0; i < 40 && !ok; i++) {
          await sleep(3000);
          ok = !!(await discover(this.config)).find((x) => x.id === id)?.online;
        }
        if (!ok) throw new Error('模擬器開機後連不上');
        await sleep(15000); // 等 Android 桌面載入
      }
      await this.launchGame(id, s.pkg);
      this._emit(id, d.name, 'relaunched', { pkg: s.pkg });
    } catch (e) {
      this._emit(id, d.name, 'relaunchFailed', { pkg: s.pkg, error: e.message });
    }
  }
}
