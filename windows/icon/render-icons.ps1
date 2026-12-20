# 改了 icon.mjs 之後執行：產生 SVG 頁面，用 Edge 輸出 big／small／square.png（1024x1024），再執行 make-icons.ps1
$ErrorActionPreference = 'Stop'
node (Join-Path $PSScriptRoot 'icon.mjs')
$edge = "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"
$profile = Join-Path $env:TEMP 'e2l-icon-edge'
foreach ($k in 'big', 'small', 'square') {
    $html = Join-Path $PSScriptRoot "src-$k.html"
    $png = Join-Path $PSScriptRoot "$k.png"
    if (Test-Path $png) { Remove-Item $png }
    # 用 Start-Process：Edge 把訊息寫到 stderr，直接呼叫會被 PowerShell 5.1 當成錯誤
    $a = '--headless=new', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000', '--window-size=1024,1024', "--user-data-dir=`"$profile`"", "--screenshot=`"$png`"", ("`"file:///" + ($html -replace '\\', '/') + '"')
    Start-Process $edge -ArgumentList $a -Wait -WindowStyle Hidden
    # Edge 有時會先結束、稍後才寫好檔案
    for ($i = 0; $i -lt 100 -and -not (Test-Path $png); $i++) { Start-Sleep -Milliseconds 200 }
    if (-not (Test-Path $png)) { throw "Edge 沒有輸出 $png" }
    Start-Sleep -Milliseconds 300
    Remove-Item $html
}
& (Join-Path (Split-Path $PSScriptRoot -Parent) 'make-icons.ps1')
