// Easy2Link 圖示（雙箭頭：兩支半箭頭上下咬合）：產生 big／small／square 三種 1024x1024 的 SVG 頁面，再由 render-icons.ps1 用 Edge 輸出 PNG。
//   big    一般尺寸：四周留邊的圓角方形
//   small  32 像素以下：箭頭放大加粗、中間的縫加寬，縮小後還分得出兩支
//   square 滿版、不透明（App 商店／iOS）
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BLUE_TOP = '#2A86FF';
const BLUE_BOTTOM = '#0767F2';

// 上面那支朝右；下面那支是同一個形狀繞中心轉 180 度
const ARROW = {
  big: 'M214 470 V384 H566 V226 L810 470 Z',
  small: 'M196 460 V352 H548 V196 L828 460 Z',
};

function page(kind) {
  const full = kind === 'square';
  const small = kind === 'small';
  const inset = full ? 0 : small ? 16 : 40;
  const size = 1024 - inset * 2;
  const rx = full ? 0 : small ? 230 : 205;
  const scale = full ? 0.94 : 1;
  const arrow = `<path d="${small ? ARROW.small : ARROW.big}" fill="#FFFFFF" stroke="#FFFFFF" stroke-width="36" stroke-linejoin="round"/>`;
  return `<html><body style="margin:0;background:transparent"><svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BLUE_TOP}"/><stop offset="1" stop-color="${BLUE_BOTTOM}"/></linearGradient>
</defs>
<rect x="${inset}" y="${inset}" width="${size}" height="${size}" rx="${rx}" fill="url(#bg)"/>
<g transform="translate(512 512) scale(${scale}) translate(-512 -512)">${arrow}<g transform="rotate(180 512 512)">${arrow}</g></g>
</svg></body></html>`;
}

for (const k of ['big', 'small', 'square']) writeFileSync(path.join(HERE, `src-${k}.html`), page(k));
console.log('ok');
