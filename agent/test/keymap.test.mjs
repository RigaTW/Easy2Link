// MuMu 按鍵映射：轉換、找到目前使用的方案，以及控制台按鍵 → 觸控位置
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { convertMumu, mumuKeymap } from '../src/keymap.js';

const NONE = 2147483647;
const key = (virtual_key) => ({ device: 'keyboard', virtual_key });
const at = (rel_x, rel_y) => ({ rel_x, rel_y });
const scheme = {
  keymaps: [
    { type: 'Click', key: key(9), rel_work_position: at(0.83, 0.05) },
    { type: 'Click', key: { device: 'mouse', virtual_key: 2 }, rel_work_position: at(0.885, 0.74) },
    { type: 'Swipehold', key: key(NONE), rel_radius: 0.0365, rel_work_position: at(0.15, 0.79), left_key: key(65), top_key: key(87), right_key: key(68), bottom_key: key(83) },
    { type: 'Macro', key: key(70), rel_work_position: at(0.5, 0.5) },
    { type: 'Click', key: key(NONE), rel_work_position: at(0.5, 0.5) },
  ],
};
const { items, skipped } = convertMumu(scheme);
assert.equal(skipped, 2);
assert.deepEqual(items, [
  { type: 'point', key: 9, x: 0.83, y: 0.05 },
  { type: 'point', key: 2, x: 0.885, y: 0.74 },
  { type: 'disc', x: 0.15, y: 0.79, r: 0.0365, keys: { left: 65, up: 87, right: 68, down: 83 } },
]);

// 目前使用的方案；記錄的路徑不存在時改找同資料夾的檔案
const dir = mkdtempSync(path.join(tmpdir(), 'e2l-keymap-'));
try {
  const write = (f, o) => writeFileSync(path.join(dir, f), JSON.stringify(o));
  write('a.b-二.json', scheme);
  write('a.b.json', { Config: [], Current: { 二: { path: 'Z:/none.json' } } });
  write('a.c.json', { Config: [], Current: {} });
  writeFileSync(path.join(dir, 'a.d.json'), '{');
  assert.equal(mumuKeymap('a.b', [dir]).name, '二');
  assert.equal(mumuKeymap('a.b', [dir]).items.length, 3);
  assert.equal(mumuKeymap('a.c', [dir]).name, null);
  assert.equal(mumuKeymap('a.d', [dir]).name, null);
  assert.equal(mumuKeymap('none', [dir]).name, null);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 執行控制台網頁裡真正的按鍵程式，看送出哪些觸控
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const cut = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return html.slice(i, j); };
const sent = [], hints = [];
const ctx = vm.createContext({
  sent, hints, v: { videoWidth: 2560, videoHeight: 1440 }, ctl: (m) => sent.push(m), viewOnly: false,
  $: () => ({ classList: { contains: () => true, toggle() {} } }), T: (zh) => zh, plural: (n) => `${n}`,
  localStorage: { getItem: () => null, setItem() {} }, setTimeout, clearTimeout, setInterval, clearInterval,
  gotClip() {}, remoteIme() {},
});
vm.runInContext(cut('let keymap = null; // { name, items }', 'let hintTimer;') + 'function hint(t) { hints.push(t); }\n' +
  cut('const touch = (a, id, x, y)', '// 瀏覽器按鍵 → Android KEYCODE'), ctx);
vm.runInContext(`onDcMessage(${JSON.stringify({ t: 'keymap', name: '方案', items, skipped, source: 'mumu' })})`, ctx);
assert.match(hints[0], /^已套用MuMu按鍵映射：方案（3 鍵）/);
const press = (f, vk) => vm.runInContext(`${f}(${vk})`, ctx);
assert.equal(press('mappedDown', 9), true);
assert.equal(press('mappedUp', 9), true);
assert.deepEqual(sent.map((m) => [m.a, m.x, m.y]), [[0, 0.83, 0.05], [1, 0.83, 0.05]]);
assert.equal(press('mappedDown', 81), false); // 沒設定的鍵照樣直接打字
sent.length = 0;
press('mappedDown', 87); // W
await new Promise((r) => setTimeout(r, 300));
press('mappedUp', 87);
assert.deepEqual([sent[0].a, sent[0].x, sent[0].y], [0, 0.15, 0.79]);
assert.equal(sent.at(-1).a, 1);
assert.equal(sent.at(-1).x, 0.15);
assert.ok(Math.abs(sent.at(-1).y - (0.79 - 0.0365 * (2560 / 1440))) < 1e-9); // 往上
console.log('MuMu 按鍵映射 OK');
process.exit(0); // monitor.js 可能留著計時器
