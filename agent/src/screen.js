// 畫面辨識：用 Windows 內建的文字辨識（OCR）讀模擬器畫面上的字，比對「死亡」「斷線」之類的關鍵字。
// 另外把出事當下的畫面存到電腦（範例），之後可以拿來調整關鍵字或改成比對圖片。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const SAMPLES_DIR = path.join(DATA_DIR, 'samples');
const SAMPLES_MAX = 40; // 最多保留幾組範例（舊的自動刪）

// 預設關鍵字：遊戲的死亡、斷線視窗常見的字。使用者可以在監控設定裡改。
export const DEFAULT_WORDS = {
  death: ['死亡', '復活', '重生', '回到村莊', '返回村莊', '陣亡', '被擊殺', '擊倒了你'],
  dc: ['連線中斷', '中斷連線', '斷線', '重新連線', '重新連接', '無法連線', '連線逾時', '連線失敗', '網路異常', '網路不穩', '網路連線', '伺服器連線', '重新登入', '返回登入', '回到登入'],
};

const PS = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(-1) | Out-Null; $task.Result }
$in = [Console]::OpenStandardInput(); $ms = New-Object IO.MemoryStream; $in.CopyTo($ms)
$ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
$w = New-Object Windows.Storage.Streams.DataWriter $ras
$w.WriteBytes($ms.ToArray())
$null = Await ($w.StoreAsync()) ([uint32])
$ras.Seek(0)
$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
$max = [Windows.Media.Ocr.OcrEngine]::MaxImageDimension
$tf = New-Object Windows.Graphics.Imaging.BitmapTransform
$big = [Math]::Max($dec.PixelWidth, $dec.PixelHeight)
# 太小的畫面放大一點（字比較好認），太大的縮到辨識上限以內
$scale = [Math]::Min([double]$max / $big, [Math]::Max(1.0, 1600.0 / $big))
$tf.ScaledWidth = [uint32]($dec.PixelWidth * $scale); $tf.ScaledHeight = [uint32]($dec.PixelHeight * $scale)
$tf.InterpolationMode = 'Fant'
$bmp = Await ($dec.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied, $tf, [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation, [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
$eng = $null
# 指定語言（例如讀數字用 en-US 比較準）；沒裝就退回中文
if ($env:OCR_LANG) { try { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language $env:OCR_LANG)) } catch {} }
if (-not $eng) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language 'zh-Hant-TW')) }
if (-not $eng) { $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $eng) { [Console]::Out.Write('{"error":"no-ocr"}'); exit 0 }
$res = Await ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
$lines = foreach ($l in $res.Lines) { (@($l.Words) | ForEach-Object { $_.Text }) -join '' }
[Console]::Out.Write((@{ lang = $eng.RecognizerLanguage.LanguageTag; lines = @($lines) } | ConvertTo-Json -Compress))
`;

let ocrBroken = null; // 這台電腦沒有中文辨識時記下原因，不要每分鐘重試

/** 讀出 PNG（或 BMP）截圖上的文字，回傳每一行文字的陣列；不支援時回傳 null。lang：優先用的辨識語言。 */
export function ocrPng(png, { lang } = {}) {
  if (process.platform !== 'win32' || ocrBroken) return Promise.resolve(null);
  return new Promise((resolve) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { windowsHide: true, env: { ...process.env, OCR_LANG: lang || '' } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), 20000);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', () => resolve(null));
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out.trim());
        if (r.error === 'no-ocr') {
          ocrBroken = 'Windows 沒有安裝文字辨識語言';
          console.warn('畫面辨識：', ocrBroken);
          return resolve(null);
        }
        resolve(Array.isArray(r.lines) ? r.lines.map(String) : []);
      } catch {
        if (err) console.warn('畫面辨識失敗：', err.trim().split('\n')[0]);
        resolve(null);
      }
    });
    p.stdin.on('error', () => {});
    p.stdin.end(png);
  });
}

export const ocrStatus = () => (process.platform !== 'win32' ? '只有 Windows 支援' : ocrBroken);

/** 把「a、b，c」之類的字串拆成關鍵字清單；空白就用預設值。 */
export function parseWords(v, fallback) {
  if (Array.isArray(v)) v = v.join(',');
  const list = String(v ?? '')
    .split(/[,，、;；\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 40);
  return list.length ? list : fallback;
}

// 辨識結果的字之間常有多餘的空白、標點，比對前拿掉
const norm = (s) => s.replace(/[\s·・.,，。:：;；!！?？'"「」『』()（）[\]【】\-—_|/\\]+/g, '');

/** 看畫面上的字有沒有命中關鍵字。回傳 { kind: 'death'|'dc', word, line } 或 null。 */
export function matchWords(lines, words) {
  for (const kind of ['dc', 'death']) {
    for (const line of lines) {
      const t = norm(line);
      const word = words[kind].find((w) => t.includes(norm(w)));
      if (word) return { kind, word, line: line.slice(0, 60) };
    }
  }
  return null;
}

const stamp = () => new Date().toLocaleString('sv-SE').replace(/[-: ]/g, '').replace(/^(\d{8})(\d{6})$/, '$1-$2');
const safe = (s) => String(s || '').replace(/[^\w一-鿿-]+/g, '_').slice(0, 40);

/**
 * 存一組範例：samples/日期-時間_模擬器_原因/ 底下放截圖（1.png 最舊…）和讀到的字。
 * 回傳資料夾名稱。
 */
export function saveSample(name, label, pngs, info = {}) {
  mkdirSync(SAMPLES_DIR, { recursive: true });
  const dir = `${stamp()}_${safe(name)}_${safe(label)}`;
  const full = path.join(SAMPLES_DIR, dir);
  mkdirSync(full, { recursive: true });
  pngs.forEach((png, i) => writeFileSync(path.join(full, `${i + 1}.png`), png));
  writeFileSync(path.join(full, 'info.json'), JSON.stringify({ name, label, t: Date.now(), ...info }, null, 2), 'utf8');
  try {
    const all = readdirSync(SAMPLES_DIR).filter((x) => existsSync(path.join(SAMPLES_DIR, x, 'info.json'))).sort();
    for (const old of all.slice(0, Math.max(0, all.length - SAMPLES_MAX))) rmSync(path.join(SAMPLES_DIR, old), { recursive: true, force: true });
  } catch {}
  return dir;
}
