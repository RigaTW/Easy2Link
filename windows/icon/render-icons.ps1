# 改了 owl.mjs 之後執行：產生 SVG 頁面，用 Edge 輸出 big／small／square.png（1024x1024），再執行 make-icons.ps1
$ErrorActionPreference = 'Stop'
node (Join-Path $PSScriptRoot 'owl.mjs')
$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
$profile = Join-Path $env:TEMP 'e2l-icon-edge'
foreach ($k in 'big', 'small', 'square') {
    $html = Join-Path $PSScriptRoot "src-$k.html"
    & $edge --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 --window-size=1024,1024 "--user-data-dir=$profile" "--screenshot=$(Join-Path $PSScriptRoot "$k.png")" ("file:///" + ($html -replace '\', '/')) 2>$null | Out-Null
    Remove-Item $html
}
& (Join-Path (Split-Path $PSScriptRoot -Parent) 'make-icons.ps1')
