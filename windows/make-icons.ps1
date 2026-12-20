# 產生 Easy2Link 圖示：Windows 的 .ico、控制台的 icon.png、Android／iOS／Linux 啟動圖示。
# 原圖在 windows\icon\（1024x1024，由 icon.mjs 產生、icon\render-icons.ps1 用 Edge 輸出）：
#   big.png    一般尺寸（四周留邊的圓角方形）
#   small.png  32 像素以下用（線條較粗，縮小後還看得清楚）
#   square.png 滿版（給 App 商店／iOS 用，不能有透明邊）
param([string]$Root = (Split-Path $PSScriptRoot -Parent))
Add-Type -AssemblyName System.Drawing

$src = @{}
foreach ($n in 'big', 'small', 'square') { $src[$n] = [System.Drawing.Image]::FromFile((Join-Path $PSScriptRoot "icon\$n.png")) }

function New-IconBitmap([int]$size, [string]$kind = '') {
    if (-not $kind) { $kind = $(if ($size -le 32) { 'small' } else { 'big' }) }
    # 滿版的用不含透明度的格式：縮圖時邊緣會混到透明，iOS 圖示不能有透明
    $fmt = $(if ($kind -eq 'square') { 'Format24bppRgb' } else { 'Format32bppArgb' })
    $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::$fmt)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.InterpolationMode = 'HighQualityBicubic'
    $g.SmoothingMode = 'HighQuality'
    $g.PixelOffsetMode = 'HighQuality'
    $g.CompositingQuality = 'HighQuality'
    $g.Clear([System.Drawing.Color]::Transparent)
    $wrap = New-Object System.Drawing.Imaging.ImageAttributes
    $wrap.SetWrapMode('TileFlipXY')
    $g.DrawImage($src[$kind], (New-Object System.Drawing.Rectangle 0, 0, $size, $size), 0, 0, $src[$kind].Width, $src[$kind].Height, 'Pixel', $wrap)
    $wrap.Dispose()
    $g.Dispose()
    return $bmp
}

function Save-Png($bmp, $file) {
    New-Item -ItemType Directory -Force (Split-Path $file) | Out-Null
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
}

# ICO 的一個尺寸：256 用 PNG；其他用傳統 BMP（.NET 的 Icon／工作列圖示只看得懂這種）
function Get-IcoEntry([int]$sz) {
    $bmp = New-IconBitmap $sz
    $ms = New-Object System.IO.MemoryStream
    if ($sz -ge 256) { $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); return , $ms.ToArray() }
    $w = New-Object System.IO.BinaryWriter $ms
    $maskRow = [int]([math]::Ceiling($sz / 32.0) * 4)
    $w.Write([uint32]40); $w.Write([int32]$sz); $w.Write([int32]($sz * 2)); $w.Write([uint16]1); $w.Write([uint16]32)
    $w.Write([uint32]0); $w.Write([uint32]($sz * $sz * 4 + $maskRow * $sz)); $w.Write([int32]0); $w.Write([int32]0); $w.Write([uint32]0); $w.Write([uint32]0)
    $rect = New-Object System.Drawing.Rectangle 0, 0, $sz, $sz
    $data = $bmp.LockBits($rect, 'ReadOnly', [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $buf = New-Object byte[] ($data.Stride * $sz)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $buf, 0, $buf.Length)
    $bmp.UnlockBits($data)
    for ($y = $sz - 1; $y -ge 0; $y--) { $w.Write($buf, $y * $data.Stride, $sz * 4) }   # 由下往上
    $w.Write((New-Object byte[] ($maskRow * $sz)))                                       # AND 遮罩（用 alpha，全 0）
    $w.Flush()
    return , $ms.ToArray()
}

$sizes = 16, 20, 24, 32, 40, 48, 64, 128, 256
$pngs = foreach ($sz in $sizes) { , (Get-IcoEntry $sz) }
$ico = Join-Path $Root 'windows\tray\Easy2Link.ico'
$fs = [System.IO.File]::Create($ico)
$bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]; $len = $pngs[$i].Length
    $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz }))); $bw.Write([byte]($(if ($sz -ge 256) { 0 } else { $sz })))
    $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([uint16]1); $bw.Write([uint16]32)
    $bw.Write([uint32]$len); $bw.Write([uint32]$offset); $offset += $len
}
foreach ($p in $pngs) { $bw.Write($p) }
$bw.Close()

Save-Png (New-IconBitmap 192) (Join-Path $Root 'agent\public\icon.png')

$android = @{ 'mdpi' = 48; 'hdpi' = 72; 'xhdpi' = 96; 'xxhdpi' = 144; 'xxxhdpi' = 192 }
foreach ($k in $android.Keys) {
    Save-Png (New-IconBitmap $android[$k]) (Join-Path $Root "app\android\app\src\main\res\mipmap-$k\ic_launcher.png")
}
Save-Png (New-IconBitmap 1024 'square') (Join-Path $Root 'app\assets\icon-1024.png')
# iOS：滿版、不透明；檔名裡的尺寸 × 倍率就是像素
Get-ChildItem (Join-Path $Root 'app\ios\Runner\Assets.xcassets\AppIcon.appiconset') -Filter 'Icon-App-*.png' -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.Name -match 'Icon-App-([\d.]+)x[\d.]+@(\d)x\.png') {
        $px = [int][math]::Round([double]$Matches[1] * [int]$Matches[2])
        $bmp = New-IconBitmap $px 'square'; Save-Png $bmp $_.FullName; $bmp.Dispose()
    }
}
# Linux 啟動圖示、手機 App 的 Windows 版
Save-Png (New-IconBitmap 192) (Join-Path $Root 'linux\icon.png')
Copy-Item $ico (Join-Path $Root 'app\windows\runner\resources\app_icon.ico') -Force
foreach ($i in $src.Values) { $i.Dispose() }
Write-Host "圖示已產生"
