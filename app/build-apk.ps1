# 編譯 Android 正式版 APK，輸出到 app\dist\Easy2Link.apk
# Windows 路徑長度有 260 字元限制，所以先複製到短路徑再編譯。
param([string]$Work = (Join-Path $env:TEMP 'emuremote-app'))
$ErrorActionPreference = 'Stop'
$Src = $PSScriptRoot
robocopy $Src $Work /MIR /XD build .dart_tool dist /NFL /NDL /NJH /NJS | Out-Null
Push-Location $Work
try {
    $ErrorActionPreference = 'Continue'
    $flutter = (Get-Command flutter).Source
    & $flutter pub get | Out-Null
    & $flutter build apk --release
    if ($LASTEXITCODE -ne 0) { throw 'APK 編譯失敗' }
    $ErrorActionPreference = 'Stop'
} finally { Pop-Location }
New-Item -ItemType Directory -Force (Join-Path $Src 'dist') | Out-Null
$out = Join-Path $Src 'dist\Easy2Link.apk'
Copy-Item (Join-Path $Work 'build\app\outputs\flutter-apk\app-release.apk') $out -Force
Write-Host ("完成：{0}（{1:N1} MB）" -f $out, ((Get-Item $out).Length / 1MB))
exit 0
