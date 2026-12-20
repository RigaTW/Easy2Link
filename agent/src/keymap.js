// 套用雷電和 MuMu 的「按鍵映射」：讀取模擬器所在電腦上的設定檔，轉成觀看端用的簡單格式。
// 觀看端（控制台網頁）收到後，把鍵盤／滑鼠按鍵轉成觸控，效果和在雷電視窗裡按鍵一樣。
//
// 雷電檔案位置：<雷電資料夾>/vms/customizeConfigs/
//   <套件>.smp  → resolutionRelatives["1920x1080"].keyboardId ＝ 目前使用的 .kmp 檔名
//   <套件>_<解析度>.kmp → keyboardMappings（座標是 0～10000 的相對位置）
//
// MuMu 檔案位置：%APPDATA%/Netease/MuMuPlayer/data/keymapConfig/（同一台電腦的所有 MuMu 共用）
//   <套件>.json → Current ＝ 目前使用的方案名稱與檔案路徑
//   <套件>-<方案>.json → keymaps（座標是 0～1 的相對位置，搖桿半徑以畫面寬度計，和雷電一樣）
//
// 按鍵碼是 Windows 虛擬鍵碼：65＝A、48～57＝數字鍵、32＝空白鍵；2＝滑鼠右鍵、4＝中鍵、5／6＝側鍵。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { adbS } from './adb.js';
import { instanceBySerial } from './emulators.js';
import { foregroundPackage as mumuForeground } from './monitor.js';

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));

/** 模擬器目前在前景的 App 套件名稱。 */
export async function foregroundPackage(serial) {
  const out = await adbS(serial, ['shell', 'dumpsys window | grep -E "mCurrentFocus|mFocusedApp"'], { timeout: 5000 });
  return out.match(/\bu0 ([A-Za-z0-9_.]+)\//)?.[1] || null;
}

const sizeCache = new Map();
async function screenSize(serial) {
  if (!sizeCache.has(serial)) {
    const out = await adbS(serial, ['shell', 'wm size'], { timeout: 5000 }).catch(() => '');
    const all = [...out.matchAll(/(\d+)x(\d+)/g)];
    const m = all.at(-1); // 有 Override size 時用覆寫後的
    sizeCache.set(serial, m ? [Number(m[1]), Number(m[2])] : null);
  }
  return sizeCache.get(serial);
}

const pct = (v) => Math.round(Number(v) || 0) / 10000;

/** 把一個 .kmp 轉成觀看端格式；不支援的類型（巨集等）只計數。 */
export function convertKmp(kmp) {
  const items = [];
  let skipped = 0;
  for (const m of kmp.keyboardMappings || []) {
    const d = m.data || {};
    switch (m.class) {
      case 'ClassKeyboardPoint': // 按住＝手指按住該點，放開＝手指離開
        if (d.key) items.push({ type: 'point', key: d.key, x: pct(d.point?.x), y: pct(d.point?.y) });
        else skipped++;
        break;
      case 'ClassKeyboardCurve': // 按一下＝依時間沿路徑滑動（兩點同位置就是點一下）
        if (d.key && d.curve?.length) {
          items.push({ type: 'curve', key: d.key, path: d.curve.map((p) => ({ x: pct(p.x), y: pct(p.y), t: Number(p.timing) || 0 })) });
        } else skipped++;
        break;
      case 'ClassKeyboardDisc': // WASD 搖桿
        items.push({
          type: 'disc',
          x: pct(d.origin?.x),
          y: pct(d.origin?.y),
          r: pct(d.radius),
          keys: { left: d.leftKey, up: d.upKey, right: d.rightKey, down: d.downKey },
        });
        break;
      default:
        skipped++;
    }
  }
  return { items, skipped };
}

// MuMu 沒有設定的按鍵會寫成 2147483647
const mumuKey = (k) => (k?.virtual_key > 0 && k.virtual_key < 255 ? k.virtual_key : 0);

/** 把 MuMu 的一個方案轉成觀看端格式；不支援的類型（曲線、巨集、射擊視角等）只計數。 */
export function convertMumu(cfg) {
  const items = [];
  let skipped = 0;
  for (const m of cfg.keymaps || []) {
    const x = Number(m.rel_work_position?.rel_x);
    const y = Number(m.rel_work_position?.rel_y);
    const ok = Number.isFinite(x) && Number.isFinite(y);
    if (ok && m.type === 'Click' && mumuKey(m.key)) {
      items.push({ type: 'point', key: mumuKey(m.key), x, y });
    } else if (ok && m.type === 'Swipehold' && Number(m.rel_radius) > 0) {
      items.push({
        type: 'disc',
        x,
        y,
        r: Number(m.rel_radius),
        keys: { left: mumuKey(m.left_key) || -1, up: mumuKey(m.top_key) || -1, right: mumuKey(m.right_key) || -1, down: mumuKey(m.bottom_key) || -1 },
      });
    } else skipped++;
  }
  return { items, skipped };
}

/** MuMu 存放按鍵映射的資料夾（國際版等的資料夾名稱不同，所以全部找）。 */
function mumuKeymapDirs(base = path.join(process.env.APPDATA || '', 'Netease')) {
  try {
    return readdirSync(base).filter((d) => /^MuMu/i.test(d)).map((d) => path.join(base, d, 'data', 'keymapConfig')).filter((d) => existsSync(d));
  } catch {
    return [];
  }
}

/** 讀取 MuMu 裡這個 App 目前使用的方案。 */
export function mumuKeymap(pkg, dirs = mumuKeymapDirs()) {
  const none = { package: pkg, name: null, items: [], source: 'mumu' };
  const index = dirs
    .map((dir) => ({ dir, file: path.join(dir, `${pkg}.json`) }))
    .filter((x) => existsSync(x.file))
    .sort((a, b) => statSync(b.file).mtimeMs - statSync(a.file).mtimeMs)[0];
  if (!index) return none;
  try {
    const [name, cur] = Object.entries(readJson(index.file).Current || {})[0] || [];
    if (!name) return none;
    const file = [cur?.path, path.join(index.dir, `${pkg}-${name}.json`)].find((f) => f && existsSync(f));
    if (!file) return none;
    return { ...none, name, ...convertMumu(readJson(file)) };
  } catch (e) {
    return { ...none, error: e.message };
  }
}

/**
 * 找出這個模擬器目前前景 App 的按鍵映射。
 * 回傳 { package, name, items, skipped } 或 { package, name: null }（沒有設定映射）。
 */
export async function keymapFor(serial) {
  const inst = instanceBySerial(serial);
  if (inst?.kind === 'mumu') {
    const app = await mumuForeground(serial).catch(() => null); // MuMu 會把 App 開在第二個畫面
    return app ? mumuKeymap(app) : { package: null, name: null, items: [], source: 'mumu' };
  }
  const pkg = await foregroundPackage(serial).catch(() => null);
  if (!inst || inst.kind !== 'ldplayer' || !pkg) return { package: pkg, name: null, items: [] };
  const dir = path.join(path.dirname(inst.exe), 'vms', 'customizeConfigs');
  let file = null;
  const smp = path.join(dir, `${pkg}.smp`);
  const size = await screenSize(serial);
  if (existsSync(smp)) {
    try {
      const rel = readJson(smp).resolutionRelatives || {};
      const keys = size ? [`${size[0]}x${size[1]}`, `${size[1]}x${size[0]}`] : [];
      const hit = keys.map((k) => rel[k]).find((r) => r?.keyboardId) || Object.values(rel).find((r) => r?.keyboardId);
      if (hit) file = hit.keyboardId;
    } catch {}
  }
  if (!file || !existsSync(path.join(dir, file))) {
    // 沒有 .smp 紀錄時，找同套件、同解析度的 .kmp
    let list = [];
    try {
      list = readdirSync(dir).filter((f) => f.startsWith(pkg + '_') && f.endsWith('.kmp'));
    } catch {}
    file = (size && list.find((f) => f.includes(`_${size[0]}x${size[1]}`))) || list[0] || null;
  }
  if (!file) return { package: pkg, name: null, items: [] };
  try {
    const { items, skipped } = convertKmp(readJson(path.join(dir, file)));
    return { package: pkg, name: file.replace(/\.kmp$/, ''), items, skipped };
  } catch (e) {
    return { package: pkg, name: null, items: [], error: e.message };
  }
}
