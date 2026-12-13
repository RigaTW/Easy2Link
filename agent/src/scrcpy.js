import { EventEmitter } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { adbS, adbSpawn } from './adb.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_FILE = process.env.SCRCPY_SERVER || path.resolve(HERE, '..', 'vendor', 'scrcpy-server');
export const SERVER_VERSION = '5.0.1';
// 每次啟動用自己的檔名：scrcpy 結束時（cleanup=true）會刪掉自己的伺服器檔，
// 共用同一個檔名的話，舊的那份結束時會刪到新推上去的檔案，新的就啟動不了
const devicePath = (scid) => `/data/local/tmp/emu-remote-scrcpy-${scid}.jar`;

const MSG_INJECT_KEYCODE = 0;
const MSG_INJECT_TEXT = 1;
const MSG_INJECT_TOUCH = 2;
const MSG_BACK_OR_SCREEN_ON = 4;
const MSG_SET_CLIPBOARD = 9;
const MSG_RESET_VIDEO = 17;

// 編碼器不接受指定 H.264 profile 的模擬器（例如 MuMu 只有舊式 OMX.google.h264.encoder），改用預設設定
const NO_PROFILE = new Set();
const WITH_PROFILE = 'profile=1,i-frame-interval:float=2';
const PLAIN = 'i-frame-interval:float=2';

// 模擬器的聲音：scrcpy 要 Android 11 以上才能錄（MuMu 12 可以、雷電 9 是 Android 9 不行）
const SDK = new Map(); // serial → Android SDK 版本
const NO_AUDIO = new Set(); // 開了聲音就啟動失敗的模擬器，之後不再試
async function sdkOf(serial) {
  if (!SDK.has(serial)) {
    const v = Number(String(await adbS(serial, ['shell', 'getprop', 'ro.build.version.sdk']).catch(() => '')).trim()) || 0;
    SDK.set(serial, v);
  }
  return SDK.get(serial);
}

export const KEYCODES = { home: 3, back: 4, recents: 187, power: 26, volup: 24, voldown: 25 };

class Reader {
  constructor(socket) {
    this.chunks = [];
    this.length = 0;
    this.waiter = null;
    this.ended = false;
    socket.on('data', (d) => {
      this.chunks.push(d);
      this.length += d.length;
      this._wake();
    });
    const end = () => {
      this.ended = true;
      this._wake();
    };
    socket.on('end', end);
    socket.on('close', end);
    socket.on('error', end);
  }
  _wake() {
    const w = this.waiter;
    this.waiter = null;
    if (w) w();
  }
  async read(n) {
    while (this.length < n) {
      if (this.ended) throw new Error('socket closed');
      await new Promise((r) => (this.waiter = r));
    }
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
    return Buffer.from(out);
  }
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => resolve(s));
    s.once('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ScrcpySession extends EventEmitter {
  constructor(serial, opts = {}) {
    super();
    this.serial = serial;
    this.opts = { maxSize: 1280, maxFps: 30, bitRate: 4_000_000, ...opts };
    this.bitRate = this.opts.bitRate;
    this.scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0');
    this.port = 0;
    this.width = 0;
    this.height = 0;
    this.config = null;
    this.deviceName = '';
    this.closed = false;
    this.lastReset = 0;
    this.audio = false; // 有 Opus 聲音（Android 11 以上）
  }

  async start() {
    for (let attempt = 0; ; attempt++) {
      this.codecError = false;
      try {
        await this._startOnce();
        return this;
      } catch (e) {
        this._teardown();
        if (this.closed) throw e;
        if (this.wantAudio && !NO_AUDIO.has(this.serial)) {
          NO_AUDIO.add(this.serial);
          this.emit('log', `開聲音後啟動失敗，改成只傳畫面：${e.message}`);
          attempt--;
          continue;
        }
        if (attempt === 0 && this.codecError && !this.opts.codecOptions && !NO_PROFILE.has(this.serial)) {
          NO_PROFILE.add(this.serial);
          this.emit('log', '編碼器不支援指定的 H.264 profile，改用預設設定重試');
          continue;
        }
        this.close(e.message);
        throw e;
      }
    }
  }

  async _startOnce() {
    this.scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0');
    this.starting = true;
    let failStart;
    const failed = new Promise((_, reject) => (failStart = reject));
    failed.catch(() => {});
    // 啟動途中出錯：讓 start() 決定要不要重試；啟動完成後出錯：關閉連線
    const fail = (reason) => (this.starting ? failStart(new Error(reason)) : this.close(reason));
    await adbS(this.serial, ['push', SERVER_FILE, devicePath(this.scid)], { timeout: 30000 });
    const fwd = await adbS(this.serial, ['forward', 'tcp:0', `localabstract:scrcpy_${this.scid}`]);
    this.port = Number(fwd.trim());
    if (!this.port) throw new Error(`adb forward 失敗：${fwd}`);

    const o = this.opts;
    this.wantAudio = this.opts.audio !== false && !NO_AUDIO.has(this.serial) && (await sdkOf(this.serial)) >= 30;
    this.audio = false;
    const args = [
      'shell',
      `CLASSPATH=${devicePath(this.scid)}`,
      'app_process', '/', 'com.genymobile.scrcpy.Server', SERVER_VERSION,
      `scid=${this.scid}`,
      'log_level=info',
      'tunnel_forward=true',
      ...(this.wantAudio ? ['audio=true', 'audio_codec=opus', 'audio_bit_rate=128000'] : ['audio=false']),
      'control=true',
      'video_codec=h264',
      `max_size=${o.maxSize}`,
      `max_fps=${o.maxFps}`,
      `video_bit_rate=${o.bitRate}`,
      `video_codec_options=${o.codecOptions || (NO_PROFILE.has(this.serial) ? PLAIN : WITH_PROFILE)}`,
      'stay_awake=true',
      'cleanup=true',
    ];
    const proc = (this.proc = adbSpawn(this.serial, args));
    const onLog = (d) => {
      const text = d.toString().trim();
      if (/CodecException|Capture\/encoding error/.test(text)) this.codecError = true;
      this.emit('log', text);
    };
    proc.stdout.on('data', onLog);
    proc.stderr.on('data', onLog);
    proc.on('exit', () => proc === this.proc && fail('server exited'));

    let video;
    let lastErr;
    for (let i = 0; i < 50 && !this.closed; i++) {
      try {
        const s = await connect(this.port);
        const r = new Reader(s);
        await r.read(1);
        video = { socket: s, reader: r };
        break;
      } catch (e) {
        lastErr = e;
        await sleep(100);
      }
    }
    if (!video) {
      throw new Error(`cannot connect to scrcpy server: ${lastErr?.message}`);
    }
    this.video = video;
    // 連線順序：畫面、聲音、操作
    if (this.wantAudio) {
      const s = await connect(this.port);
      this.audioSock = s;
      this._audioLoop(new Reader(s)).catch(() => {});
    }
    this.control = await connect(this.port);
    this.control.on('data', () => {});
    this.control.on('error', () => {});

    const meta = await video.reader.read(64);
    this.deviceName = meta.subarray(0, meta.indexOf(0) >= 0 ? meta.indexOf(0) : 64).toString('utf8');
    const codec = (await video.reader.read(4)).readUInt32BE(0);
    if (codec !== 0x68323634) throw new Error(`unexpected codec 0x${codec.toString(16)}`);
    this._loop(video).catch((e) => video === this.video && fail(e.message));
    let t;
    await Promise.race([
      failed,
      new Promise((resolve, reject) => {
        t = setTimeout(() => reject(new Error('no video size')), 10000);
        this.once('size', resolve);
      }),
    ]).finally(() => clearTimeout(t));
    // 聲音的開頭通常和畫面一起到；等一下下，觀看端才知道要不要準備聲音
    if (this.wantAudio && !this.audio) await new Promise((r) => { const t2 = setTimeout(r, 1500); this.once('audio', () => { clearTimeout(t2); r(); }); });
    this.starting = false;
  }

  async _loop(video) {
    const r = video.reader;
    while (!this.closed) {
      const head = await r.read(12);
      if (head[0] & 0x80) {
        this.width = head.readUInt32BE(4);
        this.height = head.readUInt32BE(8);
        this.emit('size', this.width, this.height);
        continue;
      }
      const ptsAndFlags = head.readBigUInt64BE(0);
      const size = head.readUInt32BE(8);
      const data = await r.read(size);
      const isConfig = (ptsAndFlags & (1n << 62n)) !== 0n;
      const isKey = (ptsAndFlags & (1n << 61n)) !== 0n;
      const pts = Number(ptsAndFlags & ((1n << 61n) - 1n));
      if (isConfig) {
        this.config = data;
        continue;
      }
      const payload = isKey && this.config ? Buffer.concat([this.config, data]) : data;
      this.emit('frame', { data: payload, pts, key: isKey });
    }
  }

  async _audioLoop(r) {
    const codec = (await r.read(4)).readUInt32BE(0);
    if (codec !== 0x6f707573) {
      // 0＝這台不支援（例如 Android 10 以下）、1＝錄音失敗
      this.emit('log', codec === 0 ? '模擬器不支援傳聲音' : `模擬器聲音無法使用（${codec}）`);
      return;
    }
    this.audio = true;
    this.emit('audio');
    while (!this.closed) {
      const head = await r.read(12);
      const pf = head.readBigUInt64BE(0);
      const size = head.readUInt32BE(8);
      const data = await r.read(size);
      if (pf & (1n << 62n)) continue; // 設定封包（OpusHead）
      const pts = Number(pf & ((1n << 61n) - 1n)); // 微秒
      this.emit('opus', { data, ts: Math.round((pts * 48) / 1000) >>> 0 });
    }
  }

  _send(buf) {
    if (this.control && !this.control.destroyed) this.control.write(buf);
  }

  touch(action, pointerId, nx, ny) {
    if (!this.width) return;
    const x = Math.max(0, Math.min(this.width - 1, Math.round(nx * this.width)));
    const y = Math.max(0, Math.min(this.height - 1, Math.round(ny * this.height)));
    const b = Buffer.alloc(32);
    b.writeUInt8(MSG_INJECT_TOUCH, 0);
    b.writeUInt8(action, 1);
    b.writeBigUInt64BE(BigInt(pointerId), 2);
    b.writeInt32BE(x, 10);
    b.writeInt32BE(y, 14);
    b.writeUInt16BE(this.width, 18);
    b.writeUInt16BE(this.height, 20);
    b.writeUInt16BE(action === 1 ? 0 : 0xffff, 22);
    b.writeUInt32BE(0, 24);
    b.writeUInt32BE(0, 28);
    this._send(b);
  }

  key(name) {
    if (name === 'back') {
      for (const action of [0, 1]) this._send(Buffer.from([MSG_BACK_OR_SCREEN_ON, action]));
      return;
    }
    const code = KEYCODES[name];
    if (code === undefined) return;
    for (const action of [0, 1]) {
      const b = Buffer.alloc(14);
      b.writeUInt8(MSG_INJECT_KEYCODE, 0);
      b.writeUInt8(action, 1);
      b.writeUInt32BE(code, 2);
      b.writeUInt32BE(0, 6);
      b.writeUInt32BE(0, 10);
      this._send(b);
    }
  }

  /** 鍵盤按鍵：action 0＝按下、1＝放開；code 是 Android KEYCODE；meta 是 Android metaState。 */
  keycode(action, code, meta = 0, repeat = 0) {
    if (!Number.isInteger(code) || code <= 0 || code > 400) return;
    const b = Buffer.alloc(14);
    b.writeUInt8(MSG_INJECT_KEYCODE, 0);
    b.writeUInt8(action ? 1 : 0, 1);
    b.writeUInt32BE(code, 2);
    b.writeUInt32BE(repeat >>> 0, 6);
    b.writeUInt32BE(meta >>> 0, 10);
    this._send(b);
  }

  /**
   * 輸入文字。英數字和常用符號直接打（scrcpy 的 INJECT_TEXT 只認得鍵盤上有的字）；
   * 中文、表情符號等改成放進模擬器的剪貼簿再貼上。
   */
  text(s) {
    s = String(s || '');
    if (!s) return;
    if (/^[\x20-\x7e]*$/.test(s)) {
      // 一次最多 300 位元組
      for (let i = 0; i < s.length; i += 280) {
        const t = Buffer.from(s.slice(i, i + 280), 'utf8');
        const b = Buffer.alloc(5);
        b.writeUInt8(MSG_INJECT_TEXT, 0);
        b.writeUInt32BE(t.length, 1);
        this._send(Buffer.concat([b, t]));
      }
      return;
    }
    const t = Buffer.from(s.slice(0, 20000), 'utf8');
    const b = Buffer.alloc(14);
    b.writeUInt8(MSG_SET_CLIPBOARD, 0);
    b.writeBigUInt64BE(0n, 1); // sequence 0＝不要回覆
    b.writeUInt8(1, 9); // paste
    b.writeUInt32BE(t.length, 10);
    this._send(Buffer.concat([b, t]));
  }

  /**
   * 遊戲或 App 要求「顯示鍵盤」了嗎（有輸入框在等打字）。
   * 雷電的輸入法常常不真的顯示（mInputShown 一直是 false），所以看最近一筆顯示／隱藏要求：
   * 回傳 { key: 那一筆的時間, show: 是不是要求顯示 }，或 null（查不到）。
   */
  async imeState() {
    const out = String(await adbS(this.serial, ['shell', 'dumpsys', 'input_method'], { timeout: 4000 }).catch(() => ''));
    if (!out) return null;
    const shown = /mInputShown=true/.test(out);
    let key = '';
    let reason = '';
    const re = /SoftInputShowHideHistory #\d+:\s*\n\s*time=([^\n]+?)\s*\(timestamp=(\d+)\)\s*\n\s*reason=(\S+)/g;
    let best = -1;
    for (let m; (m = re.exec(out)); ) {
      const ts = Number(m[2]);
      if (ts > best) { best = ts; key = m[2]; reason = m[3]; }
    }
    return { key, show: shown || /^SHOW/.test(reason), shown };
  }

  /**
   * 要一張關鍵畫面。scrcpy 只能「重新開始擷取」：會停一下（約 100 ms）、送出很大的關鍵畫面。
   * 手機掉封包時的要求（force＝false）至少隔 4 秒，反正每 2 秒本來就有一張關鍵畫面；
   * 剛連上、塞車丟掉畫面時（force）才馬上重來。
   */
  requestKeyframe(force = false) {
    const now = Date.now();
    if (now - this.lastReset < (force ? 300 : 4000)) return;
    this.lastReset = now;
    this._send(Buffer.from([MSG_RESET_VIDEO]));
  }

  /** 結束這一次的連線（不通知外面；start() 重試時也會用） */
  _teardown() {
    const { video, control, proc, port, audioSock } = this;
    this.video = this.control = this.proc = this.audioSock = null;
    this.port = 0;
    video?.socket.destroy();
    audioSock?.destroy();
    control?.destroy();
    try {
      proc?.kill();
    } catch {}
    if (port) adbS(this.serial, ['forward', '--remove', `tcp:${port}`]).catch(() => {});
  }

  close(reason = 'closed') {
    if (this.closed) return;
    this.closed = true;
    this.starting = false;
    this._teardown();
    this.emit('close', reason);
  }
}
