// Easy2Link 圖示（貓頭鷹）：產生 big／small／square 三種 1024x1024 的 SVG 頁面，再由 render-icons.ps1 用 Edge 輸出 PNG。
//   big    一般尺寸：四周留邊的圓角方形
//   small  32 像素以下：線條加粗、眼睛放大，縮小後還認得出來
//   square 滿版、不透明（App 商店／iOS）
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BLUE_TOP = '#2A86FF';
const BLUE_BOTTOM = '#0767F2';

function owl({ ring = 165, hole = 108, pupil = 30, eyeY = 600, eyeDx = 168 }) {
  const L = 512 - eyeDx, R = 512 + eyeDx;
  // 眉毛：兩邊尖角往中間收成 V，下緣斜斜壓住眼睛上方（看起來專注、有精神）
  const brow = `M112 250 C260 330 450 372 512 490 C574 372 764 330 912 250
    C930 360 880 440 824 470 L512 625 L200 470 C144 440 94 360 112 250 Z`;
  const px = (x) => (x < 512 ? x - 14 : x + 14);
  return `
  <mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
    <rect width="1024" height="1024" fill="black"/>
    <circle cx="${L}" cy="${eyeY}" r="${ring}" fill="white"/>
    <circle cx="${R}" cy="${eyeY}" r="${ring}" fill="white"/>
    <path d="${brow}" fill="white"/>
    <circle cx="${L}" cy="${eyeY}" r="${hole}" fill="black"/>
    <circle cx="${R}" cy="${eyeY}" r="${hole}" fill="black"/>
    <path d="${brow}" fill="white"/>
    <circle cx="${px(L)}" cy="${eyeY - 10}" r="${pupil}" fill="white"/>
    <circle cx="${px(R)}" cy="${eyeY - 10}" r="${pupil}" fill="white"/>
    <path d="M512 676 L558 718 Q563 724 559 731 L519 812 Q512 822 505 812 L465 731 Q461 724 466 718 Z" fill="white"/>
  </mask>`;
}

function page(kind) {
  const full = kind === 'square';
  const small = kind === 'small';
  const inset = full ? 0 : small ? 16 : 40;
  const size = 1024 - inset * 2;
  const rx = full ? 0 : small ? 230 : 205;
  const o = small ? { ring: 166, hole: 96, pupil: 40, eyeDx: 186 } : {};
  // small：整隻放大一點（裁掉四周留白）
  const scale = small ? 1.08 : full ? 0.92 : 1;
  const t = `translate(512 ${small ? 520 : 512}) scale(${scale}) translate(-512 -512)`;
  return `<html><body style="margin:0;background:transparent"><svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${BLUE_TOP}"/><stop offset="1" stop-color="${BLUE_BOTTOM}"/></linearGradient>
  ${owl(o)}
</defs>
<rect x="${inset}" y="${inset}" width="${size}" height="${size}" rx="${rx}" fill="url(#bg)"/>
<g transform="${t}"><rect width="1024" height="1024" fill="#FFFFFF" mask="url(#m)"/></g>
</svg></body></html>`;
}

for (const k of ['big', 'small', 'square']) writeFileSync(path.join(HERE, `src-${k}.html`), page(k));
console.log('ok');
