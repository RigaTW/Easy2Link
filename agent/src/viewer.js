import {
  H264Packetizer,
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  RtpHeader,
  RtpPacket,
} from 'werift';
import { ScrcpySession } from './scrcpy.js';
import { DesktopSession, isDesktopLike, normalizeDesktopQuality } from './desktop.js';
import { keymapFor } from './keymap.js';

const sessions = new Map();

// STUN（查對外位址，用來打洞）、IPv6、固定的 UDP 埠範圍（UPnP 開的就是這段）
let iceConfig = {};
export function setIceConfig({ stun = [], ports } = {}) {
  iceConfig = {
    iceServers: stun.map((urls) => ({ urls })),
    iceUseIpv4: true,
    iceUseIpv6: true,
    ...(ports ? { icePortRange: ports } : {}),
  };
}

// 畫質選項：maxSize 0 = 模擬器原始解析度。
// 模擬器裡只有軟體編碼器，實測（雷電 14、6 核）：
//   720p：30fps 約 30 ms、60fps 約 40 ms；900p 30fps 約 40 ms；
//   1080p 30fps 60～600 ms 不穩定，60fps 會一路累積到 0.5 秒以上。
// 2026-12 再測（雷電 14、遊戲執行中）：1080p 24fps 畫面間隔誤差 p95 約 15 ms（順），30fps 約 120 ms（會頓）。
// 所以 900p 固定 30fps、1080p 以上壓到 24fps（fpsCap），只有 max60 的可以選 60fps。
// lanBitRate：手機和電腦在同一個區網時用的位元率（畫面動得多的時候比較不會糊）。
export const QUALITIES = {
  original: { maxSize: 0, bitRate: 5_000_000, lanBitRate: 10_000_000, max60: false, fpsCap: 24 },
  1080: { maxSize: 1920, bitRate: 5_000_000, lanBitRate: 10_000_000, max60: false, fpsCap: 24 },
  900: { maxSize: 1600, bitRate: 5_000_000, lanBitRate: 8_000_000, max60: false },
  720: { maxSize: 1280, bitRate: 4_000_000, lanBitRate: 8_000_000, max60: true },
  540: { maxSize: 960, bitRate: 2_000_000, lanBitRate: 4_000_000, max60: true },
  // 主頁卡片的即時縮圖：小畫面、沒有聲音、只能看（格數由觀看端決定，最多 30）
  360: { maxSize: 640, bitRate: 700_000, lanBitRate: 1_000_000, max60: false, thumb: true },
};

export function normalizeQuality(q = {}, serial) {
  if (isDesktopLike(serial)) return normalizeDesktopQuality(q);
  const quality = QUALITIES[q.quality] ? String(q.quality) : '720';
  if (QUALITIES[quality].thumb) return { quality, fps: Math.max(5, Math.min(30, Math.round(Number(q.fps) || 30))), lan: !!q.lan };
  const fps = Number(q.fps) === 60 && QUALITIES[quality].max60 ? 60 : Math.min(30, QUALITIES[quality].fpsCap || 30);
  return { quality, fps, lan: !!q.lan };
}

const sessionKey = (serial, q) => `${serial}|${q.quality}|${q.fps}${q.lan ? '|lan' : ''}`;

async function getSession(serial, q) {
  const key = sessionKey(serial, q);
  let entry = sessions.get(key);
  if (entry) return entry.promise;
  const preset = QUALITIES[q.quality];
  const s =
    isDesktopLike(serial)
      ? new DesktopSession(q, serial)
      : new ScrcpySession(serial, {
          maxSize: preset.maxSize,
          maxFps: q.fps,
          bitRate: Math.round((q.lan ? preset.lanBitRate : preset.bitRate) * (q.fps === 60 ? 1.5 : 1)),
          audio: !preset.thumb,
        });
  entry = { key, session: s, viewers: new Set(), promise: null };
  entry.promise = s.start().then(() => s);
  sessions.set(key, entry);
  s.on('log', (l) => console.log(`[${serial}]`, l));
  s.on('close', (reason) => {
    console.log(`[${key}] session closed: ${reason}`);
    sessions.delete(key);
    for (const v of entry.viewers) v.close();
  });
  try {
    return await entry.promise;
  } catch (e) {
    sessions.delete(key);
    s.close();
    throw e;
  }
}

function releaseSession(key, viewer) {
  const entry = sessions.get(key);
  if (!entry) return;
  entry.viewers.delete(viewer);
  if (entry.viewers.size === 0) {
    setTimeout(() => {
      const e = sessions.get(key);
      if (e && e.viewers.size === 0) e.session.close('no viewers');
    }, 15000);
  }
}

/** 一個 Opus 封包有幾個取樣（48kHz），從開頭的 TOC 位元組算（RFC 6716 3.1） */
export function opusSamples(data) {
  if (!data || !data.length) return 0;
  const toc = data[0];
  const config = toc >> 3;
  const frame =
    config < 12 ? [480, 960, 1920, 2880][config & 3] // SILK：10/20/40/60ms
      : config < 16 ? [480, 960][config & 1] // Hybrid：10/20ms
        : [120, 240, 480, 960][config & 3]; // CELT：2.5/5/10/20ms
  const code = toc & 3;
  const count = code === 0 ? 1 : code === 3 ? (data[1] ?? 0) & 0x3f : 2;
  return frame * count;
}

const h264 = () =>
  new RTCRtpCodecParameters({
    mimeType: 'video/H264',
    clockRate: 90000,
    rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'goog-remb' }],
    parameters: 'profile-level-id=42e02a;packetization-mode=1;level-asymmetry-allowed=1',
  });

/**
 * 把一張畫面的封包分散送出，不要一次全部丟到網路上。
 * 關鍵畫面一張就有 100～400 KB，一口氣送出去，Wi-Fi 或路由器的緩衝一滿就會掉封包；
 * 掉了手機又會要求新的關鍵畫面，變成一直卡、畫質一直掉。小的畫面（＜24 KB）照樣馬上送。
 */
class Pacer {
  constructor(write, bps) {
    this.write = write;
    this.rate = bps / 8 / 1000; // 每毫秒可以送的位元組
    this.burst = 24 * 1024;
    this.q = [];
    this.queued = 0;
    this.budget = this.burst;
    this.last = performance.now();
    this.running = false;
    this.closed = false;
    this.run = this.run.bind(this);
  }

  /** 回傳 false：排隊的量超過 0.5 秒，已經全部丟掉（要等下一張關鍵畫面）。 */
  push(packets) {
    for (const p of packets) {
      this.q.push(p);
      this.queued += p.payload.length + 12;
    }
    if (this.queued > this.rate * 500) {
      this.q = [];
      this.queued = 0;
      return false;
    }
    if (!this.running) this.run();
    return true;
  }

  run() {
    if (this.closed) return;
    const now = performance.now();
    this.budget = Math.min(this.burst, this.budget + (now - this.last) * this.rate);
    this.last = now;
    while (this.q.length && this.budget > 0) {
      const p = this.q.shift();
      const size = p.payload.length + 12;
      this.budget -= size;
      this.queued -= size;
      this.write(p);
    }
    this.running = this.q.length > 0;
    if (this.running) setImmediate(this.run);
  }
}

const opusCodec = () =>
  new RTCRtpCodecParameters({ mimeType: 'audio/opus', clockRate: 48000, channels: 2, parameters: 'minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1' });

export class Viewer {
  constructor(serial, send, { quality, fps, lan = false, allowControl = true, clipboard = false, restricted = false, thumb = false } = {}) {
    this.serial = serial;
    // 主頁的即時縮圖：固定 360p、只能看
    if (thumb) {
      quality = '360';
      allowControl = false;
    }
    this.send = send;
    this.desktop = isDesktopLike(serial);
    this.q = normalizeQuality({ quality, fps, lan }, serial);
    this.key = sessionKey(serial, this.q);
    this.allowControl = allowControl;
    // 把這台電腦複製的文字送給觀看端：只給自己群組的人（分享連結、好友看不到這台電腦的剪貼簿）
    this.clipboard = clipboard && allowControl;
    // 好友、分享連結看單一視窗：擋掉會跳出這個視窗的按鍵（Windows 鍵、Alt+Tab、Ctrl+Esc…），只能操作這個視窗
    this.windowOnly = restricted && /^win:/.test(serial);
    this.mods = new Set();
    this.closed = false;
  }

  async start() {
    const session = await getSession(this.serial, this.q);
    this.session = session;
    sessions.get(this.key)?.viewers.add(this);

    const withAudio = !!session.audio; // 電腦的聲音，或模擬器的聲音（Android 11 以上）
    const pc = new RTCPeerConnection({ codecs: { video: [h264()], ...(withAudio ? { audio: [opusCodec()] } : {}) }, ...iceConfig });
    this.pc = pc;
    const track = new MediaStreamTrack({ kind: 'video' });
    const transceiver = pc.addTransceiver(track, { direction: 'sendonly' });
    const packetizer = new H264Packetizer({ inputFormat: 'annexb' });

    transceiver.sender.onPictureLossIndication.subscribe(() => {
      this.pli = (this.pli || 0) + 1;
      session.requestKeyframe();
    });

    // 送出的速度：區網內頻寬大，排得快一點（延遲低）；在外面照位元率的 3 倍慢慢送
    const bps = session.bitRate || 5_000_000;
    const pacer = new Pacer((p) => track.writeRtp(p), this.q.lan ? Math.max(bps * 5, 40_000_000) : Math.max(bps * 3, 10_000_000));
    this.pacer = pacer;

    let gotKey = false;
    this.onFrame = ({ data, pts, key }) => {
      if (pc.connectionState !== 'connected') return;
      if (!gotKey) {
        if (!key) return;
        gotKey = true;
      }
      const ts = Math.floor((pts * 9) / 100) >>> 0;
      if (!pacer.push(packetizer.packetize(data, ts, { isKeyframe: key }))) {
        // 網路塞住了：丟掉排隊的畫面，從下一張關鍵畫面重新開始
        gotKey = false;
        this.dropped = (this.dropped || 0) + 1;
        session.requestKeyframe(true);
      }
    };
    session.on('frame', this.onFrame);

    if (withAudio) {
      // 聲音（Opus）。時間戳記照每包實際的長度一包一包往上加：
      // 模擬器送來的時間是擷取的時間，每包 20ms 卻會標成 18～22ms，瀏覽器會把間隔當成掉了聲音一直補，
      // 聲音越積越多（實測每秒多 0.24 秒）。來源跳超過 200ms（暫停、重新開始）才重新對齊。
      const audioTrack = new MediaStreamTrack({ kind: 'audio' });
      const audioTrx = pc.addTransceiver(audioTrack, { direction: 'sendonly' });
      // 畫面和聲音放在不同的串流：同一個串流瀏覽器會做影音同步，聲音慢了畫面也跟著延後
      transceiver.sender.streamId = 'e2l-video';
      audioTrx.sender.streamId = 'e2l-audio';
      let seq = Math.floor(Math.random() * 65535);
      let outTs = null;
      let lastDur = 960;
      this.onOpus = ({ data, ts }) => {
        if (pc.connectionState !== 'connected') return;
        outTs = outTs === null ? ts : (outTs + lastDur) >>> 0;
        if (Math.abs((ts - outTs) | 0) > 48 * 200) outTs = ts;
        lastDur = opusSamples(data) || 960;
        seq = (seq + 1) & 0xffff;
        audioTrack.writeRtp(new RtpPacket(new RtpHeader({ payloadType: 111, sequenceNumber: seq, timestamp: outTs, marker: false }), data));
      };
      session.on('opus', this.onOpus);
    }

    const dc = pc.createDataChannel('control');
    this.dc = dc;
    dc.onMessage.subscribe((raw) => this.handleControl(raw.toString()));

    pc.connectionStateChange.subscribe((state) => {
      console.log(`[${this.serial}] viewer ${state}`);
      if (state === 'connected') {
        gotKey = false;
        session.requestKeyframe(true);
        setTimeout(() => !gotKey && session.requestKeyframe(true), 1200);
      }
      if (state === 'failed' || state === 'closed') this.close();
    });

    await pc.setLocalDescription(await pc.createOffer());
    if (pc.iceGatheringState !== 'complete') {
      await new Promise((r) => {
        const sub = pc.iceGatheringStateChange.subscribe((s) => {
          if (s === 'complete') {
            sub.unSubscribe?.();
            r();
          }
        });
        setTimeout(r, 3000);
      });
    }
    this.send({
      type: 'offer',
      sdp: pc.localDescription.sdp,
      width: session.width,
      height: session.height,
      name: session.deviceName,
      quality: this.q.quality,
      fps: this.q.fps,
      viewOnly: !this.allowControl,
      desktop: this.desktop,
      audio: !!withAudio,
      lan: this.q.lan,
      bitRate: bps,
    });
    this.onSize = (w, h) => this.send({ type: 'size', width: w, height: h });
    session.on('size', this.onSize);
    if (this.desktop && this.allowControl) {
      // 前景是系統管理員權限的視窗：一般模式下滑鼠鍵盤會被 Windows 擋掉，告訴觀看的人
      this.onBlocked = (app) => this.send({ type: 'desk-blocked', app: app || null, elevated: !!session.elevated });
      session.on('blocked', this.onBlocked);
      // 電腦：焦點進到輸入框（網頁搜尋欄、對話框）→ 手機跳出鍵盤
      this.onIme = (show) => this.sendIme(!!show);
      session.on('ime', this.onIme);
      if (session.blocked) this.onBlocked(session.blocked);
    }
    if (this.desktop && this.clipboard) {
      this.onClip = (text) => {
        const msg = JSON.stringify({ t: 'clip', s: text });
        if (msg.length < 200_000 && this.dc?.readyState === 'open') this.dc.send(msg);
      };
      session.on('clip', this.onClip);
    }
  }

  async answer(sdp) {
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
  }

  async addCandidate(c) {
    if (c && c.candidate) await this.pc.addIceCandidate(c).catch(() => {});
  }

  handleControl(text) {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.t === 'stats') return this.logStats(m);
    if (!this.allowControl) return;
    if (this.desktop) {
      // 電腦螢幕：滑鼠、滾輪、鍵盤（Windows 虛擬鍵碼）、文字；手機的觸控當成滑鼠左鍵
      if (m.t === 'mouse') this.session.mouse(m.a, m.b, m.x, m.y);
      else if (m.t === 'wheel') this.session.wheel(m.dy, m.dx, m.x, m.y);
      else if (m.t === 'vk') {
        if (this.windowOnly && m.a === 0 && this.blockedKey(m.k)) return;
        if ([16, 17, 18].includes(m.k)) m.a === 0 ? this.mods.add(m.k) : this.mods.delete(m.k);
        this.session.vkey(m.a, m.k);
      }
      else if (m.t === 'text') this.session.text(m.s);
      else if (m.t === 'touch') this.session.touch(m.a, m.id ?? 0, m.x, m.y);
      else if (m.t === 'clip' && typeof m.s === 'string') this.session.setClipboard(m.s);
      return;
    }
    if (m.t === 'touch') {
      this.session.touch(m.a, m.id ?? 0, m.x, m.y);
      if (m.a === 1) this.checkIme(); // 放開手指：看看是不是點到了輸入框
    } else if (m.t === 'text' && typeof m.s === 'string') this.session.text(m.s);
    else if (m.t === 'key') this.session.key(m.k);
    else if (m.t === 'kc') this.session.keycode(m.a, m.c, m.m, m.r);
    else if (m.t === 'keymap?') this.pushKeymap(true);
  }

  /** 通知觀看端：目前有沒有輸入框在等打字（手機就跳出鍵盤） */
  sendIme(show) {
    if (this.imeShown === show) return;
    this.imeShown = show;
    if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify({ t: 'ime', show }));
  }

  /** 模擬器：點擊後 0.4 秒、1.2 秒各查一次輸入法（遊戲打開輸入框通常要一點時間） */
  checkIme() {
    if (!this.session.imeState) return;
    clearTimeout(this.imeTimer);
    const check = async (again) => {
      const st = await this.session.imeState().catch(() => null);
      if (this.closed || !st) return;
      if (this.imeKey === undefined) this.imeKey = st.key; // 第一次：只記下來，不算新的要求
      else if (st.key !== this.imeKey) {
        this.imeKey = st.key;
        this.sendIme(st.show);
        return;
      }
      if (st.shown) this.sendIme(true);
      if (again) this.imeTimer = setTimeout(() => check(false), 800);
    };
    if (this.imeKey === undefined) this.session.imeState().then((st) => { if (st && this.imeKey === undefined) this.imeKey = st.key; }).catch(() => {});
    this.imeTimer = setTimeout(() => check(true), 400);
  }

  /** 手機每 10 秒回報一次收到的狀況，寫進紀錄方便查卡頓的原因。 */
  logStats(m) {
    const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : '-');
    console.log(
      `[${this.serial}] 手機收到 ${n(m.w)}x${n(m.h)} ${n(m.fps)}fps ${(Number(m.kbps) / 1000 || 0).toFixed(1)}Mbps` +
        ` 掉封包 ${n(m.lost)} 掉畫面 ${n(m.dropped)} 凍結 ${n(m.freeze)} 延遲 ${n(m.jb)}ms` +
        ` 要求關鍵畫面 ${this.pli || 0} 塞車丟棄 ${this.dropped || 0}${this.q.lan ? '（區網）' : ''}`,
    );
  }

  blockedKey(vk) {
    if (vk === 91 || vk === 92 || vk === 93) return true; // Windows 鍵、選單鍵
    if (this.mods.has(18) && (vk === 9 || vk === 27)) return true; // Alt+Tab、Alt+Esc
    if (this.mods.has(17) && vk === 27) return true; // Ctrl+Esc（開始功能表）
    if (this.mods.has(17) && this.mods.has(18) && vk === 46) return true; // Ctrl+Alt+Del
    return false;
  }

  /** 送出前景 App 的雷電按鍵映射；之後每 3 秒檢查前景 App 有沒有換。 */
  async pushKeymap(force = false) {
    if (this.closed || !this.dc) return;
    clearTimeout(this.keymapTimer);
    try {
      const km = await keymapFor(this.serial);
      const sig = `${km.package}|${km.name}`;
      if (force || sig !== this.keymapSig) {
        this.keymapSig = sig;
        this.dc.send(JSON.stringify({ t: 'keymap', ...km }));
      }
    } catch (e) {
      console.warn(`[${this.serial}] 按鍵映射讀取失敗`, e.message);
    }
    if (!this.closed) this.keymapTimer = setTimeout(() => this.pushKeymap(), 3000);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.keymapTimer);
    if (this.pacer) this.pacer.closed = true;
    if (this.onFrame) this.session?.off('frame', this.onFrame);
    if (this.onSize) this.session?.off('size', this.onSize);
    if (this.onBlocked) this.session?.off('blocked', this.onBlocked);
    if (this.onIme) this.session?.off('ime', this.onIme);
    clearTimeout(this.imeTimer);
    if (this.onOpus) this.session?.off('opus', this.onOpus);
    if (this.onClip) this.session?.off('clip', this.onClip);
    if (this.desktop) this.session?.releaseAll?.();
    this.pc?.close().catch?.(() => {});
    releaseSession(this.key, this);
    this.send({ type: 'closed' });
  }
}
