// 模擬器卡片上的縮圖：用 adb 截圖，再交給 Windows 內建的 System.Drawing 縮成小張 JPEG。
// 每台模擬器的縮圖快取一小段時間，控制台和手機同時要也只截一次。
import { execFile, spawn } from 'node:child_process';
import { ADB } from './adb.js';

const ADB_ENV = { ...process.env, ANDROID_ADB_SERVER_PORT: process.env.EMU_REMOTE_ADB_PORT || '5038' };
const TTL = 15_000;
const cache = new Map(); // serial → { at, data, pending }

export function screencap(serial) {
  return new Promise((resolve, reject) => {
    execFile(ADB, ['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 8000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: ADB_ENV }, (err, out) => {
      if (err) return reject(err);
      // 有些模擬器會在 PNG 前面多印一行警告，從 PNG 檔頭開始取
      const i = out.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      if (i < 0) return reject(new Error('截圖失敗'));
      resolve(out.subarray(i));
    });
  });
}

const PS = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$in = [Console]::OpenStandardInput(); $ms = New-Object IO.MemoryStream; $in.CopyTo($ms); $ms.Position = 0
$src = [Drawing.Image]::FromStream($ms)
$w = [int]$env:THUMB_W; $h = [int][Math]::Round($src.Height * $w / $src.Width)
$dst = New-Object Drawing.Bitmap $w, $h
$g = [Drawing.Graphics]::FromImage($dst)
$g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($src, 0, 0, $w, $h)
$enc = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$p = New-Object Drawing.Imaging.EncoderParameters 1
$p.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([long][int]$env:THUMB_Q)
$out = New-Object IO.MemoryStream; $dst.Save($out, $enc, $p)
[Console]::Out.Write([Convert]::ToBase64String($out.ToArray()))
`;

export function shrink(png, width, quality = 72) {
  return new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { windowsHide: true, env: { ...process.env, THUMB_W: String(width), THUMB_Q: String(quality) } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill(), 10000);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(timer);
      code === 0 && out ? resolve(out.trim()) : reject(new Error(err.trim().split('\n')[0] || '縮圖失敗'));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(png);
  });
}

/** 回傳 base64 JPEG（約 320 像素寬）。 */
export async function thumbnail(serial, width = 320) {
  const now = Date.now();
  const c = cache.get(serial);
  if (c?.data && now - c.at < TTL) return c.data;
  if (c?.pending) return c.pending;
  const pending = screencap(serial)
    .then((png) => shrink(png, width))
    .then((data) => {
      cache.set(serial, { at: Date.now(), data });
      return data;
    })
    .catch((e) => {
      cache.delete(serial);
      throw e;
    });
  cache.set(serial, { ...c, pending });
  return pending;
}

/** 不經過快取的截圖（掛機監控的定時截圖用）：可以指定畫質，控制檔案大小。 */
export async function snapshotJpeg(serial, width = 360, quality = 55) {
  return shrink(await screencap(serial), width, quality);
}
