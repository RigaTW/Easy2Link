// 遊戲畫面上的數值：等級與經驗值（文字辨識）。
// 位置用畫面寬高的比例（0～1）記，不同解析度的模擬器也能用；預設值是照天堂M 的畫面量的。
import { ocrPng } from './screen.js';

// [左, 上, 寬, 高]（畫面比例）
export const DEFAULT_RECTS = {
  lv: [0.0125, 0.0645, 0.025, 0.0385],
  exp: [0.04, 0.9615, 0.09, 0.0286],
};

/** 檢查使用者傳來的框：四個 0～1 的數字，寬高不能是 0。 */
export function cleanRect(r, fallback) {
  if (!Array.isArray(r) || r.length !== 4) return fallback;
  const v = r.map(Number);
  if (v.some((x) => !Number.isFinite(x) || x < 0 || x > 1) || v[2] < 0.002 || v[3] < 0.002 || v[0] + v[2] > 1.001 || v[1] + v[3] > 1.001) return fallback;
  return v.map((x) => Math.round(x * 100000) / 100000);
}

const px = (raw, rect) => {
  const x0 = Math.max(0, Math.floor(rect[0] * raw.w));
  const y0 = Math.max(0, Math.floor(rect[1] * raw.h));
  const x1 = Math.min(raw.w, Math.ceil((rect[0] + rect[2]) * raw.w));
  const y1 = Math.min(raw.h, Math.ceil((rect[1] + rect[3]) * raw.h));
  return { x0, y0, x1, y1 };
};

// ---------- 等級、經驗值（文字辨識） ----------

/** 把一塊畫面放大、轉成白底黑字（遊戲的字是亮色、背景暗），門檻值依這塊畫面的亮度決定。 */
function binarize(raw, rect, k, scale = 3) {
  const { x0, y0, x1, y1 } = px(raw, rect);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 4 || h < 4) return null;
  const gray = new Float32Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = raw.offset + ((y0 + y) * raw.w + x0 + x) * 4;
      gray[y * w + x] = 0.299 * raw.data[o] + 0.587 * raw.data[o + 1] + 0.114 * raw.data[o + 2];
    }
  const sorted = Float32Array.from(gray).sort();
  const lo = sorted[Math.floor(sorted.length / 2)];
  const hi = sorted[Math.floor(sorted.length * 0.98)];
  const t = lo + (hi - lo) * k;
  const W = w * scale;
  const H = h * scale;
  const out = new Uint8Array(W * H);
  for (let Y = 0; Y < H; Y++) {
    const fy = Math.min(h - 1, Math.max(0, (Y + 0.5) / scale - 0.5));
    const y = Math.floor(fy);
    const y2 = Math.min(h - 1, y + 1);
    const dy = fy - y;
    for (let X = 0; X < W; X++) {
      const fx = Math.min(w - 1, Math.max(0, (X + 0.5) / scale - 0.5));
      const x = Math.floor(fx);
      const x2 = Math.min(w - 1, x + 1);
      const dx = fx - x;
      const v = (gray[y * w + x] * (1 - dx) + gray[y * w + x2] * dx) * (1 - dy) + (gray[y2 * w + x] * (1 - dx) + gray[y2 * w + x2] * dx) * dy;
      out[Y * W + X] = v > t ? 0 : 255;
    }
  }
  return { w: W, h: H, px: out };
}

/** 幾張黑白小圖上下排在一起（中間留白），存成 BMP 給 Windows 文字辨識一次讀完。 */
function stackBmp(parts, pad = 24) {
  const W = Math.max(...parts.map((p) => p.w)) + pad * 2;
  const H = parts.reduce((s, p) => s + p.h + pad, pad);
  const rowBytes = (W * 3 + 3) & ~3;
  const buf = Buffer.alloc(54 + rowBytes * H, 255);
  buf.write('BM', 0);
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(W, 18);
  buf.writeInt32LE(-H, 22); // 由上往下
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(0, 30);
  buf.writeUInt32LE(rowBytes * H, 34);
  let top = pad;
  for (const p of parts) {
    for (let y = 0; y < p.h; y++)
      for (let x = 0; x < p.w; x++) {
        const v = p.px[y * p.w + x];
        const o = 54 + (top + y) * rowBytes + (pad + x) * 3;
        buf[o] = buf[o + 1] = buf[o + 2] = v;
      }
    top += p.h + pad;
  }
  return buf;
}

const mode = (list) => {
  const n = new Map();
  for (const v of list) n.set(v, (n.get(v) || 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/** 經驗值：一個框用三種門檻各做一張，上下排在一起一次辨識（不支援文字辨識時回傳 null）。 */
async function ocrExp(raw, rect) {
  const parts = [0.3, 0.4, 0.5].map((k) => binarize(raw, rect, k)).filter(Boolean);
  if (!parts.length) return [];
  return ocrPng(stackBmp(parts, 40), { lang: 'en-US' });
}

/** 等級（頭像上的大字，排在一起會讀錯順序）：每種門檻各辨識一次，四周多留白，用中文辨識比較準。 */
async function ocrLv(raw, rect) {
  const res = await Promise.all([0.4, 0.5].map((k) => binarize(raw, rect, k)).filter(Boolean).map((p) => ocrPng(stackBmp([p], 60))));
  return res.some((x) => x == null) ? null : res.flat();
}

const clean = (line) => line.replace(/\s+/g, '').replace(/[oO]/g, '0').replace(/[lI|]/g, '1');

/**
 * 讀等級與經驗值（兩個框分開辨識，一個框錯了不會影響另一個），取最多次讀到的結果。
 * 回傳 { lv, exp, lines }；讀不到的欄位是 null。不支援文字辨識時回傳 null。
 */
export async function readStats(raw, rects) {
  const [lvLines, expLines] = await Promise.all([ocrLv(raw, rects.lv), ocrExp(raw, rects.exp)]);
  if (!lvLines || !expLines) return null;
  const lvs = [];
  for (const line of lvLines) {
    const l = /^\D{0,2}(\d{1,3})\D{0,2}$/.exec(clean(line));
    if (l && Number(l[1]) >= 1 && Number(l[1]) <= 200) lvs.push(Number(l[1]));
  }
  const exps = [];
  for (const line of expLines) {
    const e = /(\d{1,3})[.,·](\d{2,6})/.exec(clean(line));
    if (e && Number(`${e[1]}.${e[2]}`) <= 100) exps.push(`${e[1]}.${e[2]}`);
  }
  return { lv: mode(lvs), exp: mode(exps), lines: [...lvLines, ...expLines] };
}
