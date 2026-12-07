// 套用雷電的「按鍵映射」：讀取模擬器所在電腦上的 .kmp 檔，轉成觀看端用的簡單格式。
// 觀看端（控制台網頁）收到後，把鍵盤／滑鼠按鍵轉成觸控，效果和在雷電視窗裡按鍵一樣。
//
// 雷電檔案位置：<雷電資料夾>/vms/customizeConfigs/
//   <套件>.smp  → resolutionRelatives["1920x1080"].keyboardId ＝ 目前使用的 .kmp 檔名
//   <套件>_<解析度>.kmp → keyboardMappings（座標是 0～10000 的相對位置）
// 按鍵碼是 Windows 虛擬鍵碼：65＝A、48～57＝數字鍵、32＝空白鍵；2＝滑鼠右鍵、4＝中鍵、5／6＝側鍵。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { adbS } from './adb.js';
import { instanceBySerial } from './emulators.js';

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

/**
 * 找出這個模擬器目前前景 App 的按鍵映射。
 * 回傳 { package, name, items, skipped } 或 { package, name: null }（沒有設定映射）。
 */
export async function keymapFor(serial) {
  const inst = instanceBySerial(serial);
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
