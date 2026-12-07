# 改 Easy2Link 的版本號（三個地方一起改）：
#   powershell -File windows\set-version.ps1 0.9.16
#   powershell -File windows\set-version.ps1 -Next            （第三碼加一）
#   加 -App 1.8.2 會一起改手機 App 的版本（versionCode 自動加一）
# 同群組的電腦只會從「版本號比較新」的電腦拿更新，所以每次要給別台電腦的編譯都要換版本號。
param(
    [string]$Version,
    [switch]$Next,
    [string]$App
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
$utf8 = New-Object System.Text.UTF8Encoding $false
$utf8Bom = New-Object System.Text.UTF8Encoding $true

$files = @{
    server  = Join-Path $Root 'agent\src\server.js'
    install = Join-Path $PSScriptRoot 'installer\install.ps1'
    tray    = Join-Path $PSScriptRoot 'tray\Easy2Link.cs'
}
$current = ([regex]::Match([IO.File]::ReadAllText($files.server), "VERSION = '([\d.]+)'")).Groups[1].Value
if ($Next) {
    $p = $current.Split('.')
    $p[2] = [string]([int]$p[2] + 1)
    $Version = $p -join '.'
}
if ($Version) {
    if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "版本號格式要像 0.9.16：$Version" }
    if ([version]$Version -le [version]$current) { throw "新版本 $Version 要比目前的 $current 大（別台電腦才會更新）" }
    $s = [IO.File]::ReadAllText($files.server)
    [IO.File]::WriteAllText($files.server, ($s -replace "VERSION = '[\d.]+'", "VERSION = '$Version'"), $utf8)
    $s = [IO.File]::ReadAllText($files.install)
    [IO.File]::WriteAllText($files.install, ($s -replace "\`$Version = '[\d.]+'", "`$`$Version = '$Version'"), $utf8Bom)
    $s = [IO.File]::ReadAllText($files.tray)
    [IO.File]::WriteAllText($files.tray, ($s -replace 'Version\("[\d.]+"\)', "Version(`"$Version.0`")"), $utf8Bom)
    Write-Host "Easy2Link：$current → $Version"
}
if ($App) {
    $pub = Join-Path $Root 'app\pubspec.yaml'
    $s = [IO.File]::ReadAllText($pub)
    $m = [regex]::Match($s, '(?m)^version: ([\d.]+)\+(\d+)')
    if (-not $m.Success) { throw 'pubspec.yaml 找不到 version' }
    $code = [int]$m.Groups[2].Value + 1
    [IO.File]::WriteAllText($pub, ($s -replace '(?m)^version: [\d.]+\+\d+', "version: $App+$code"), $utf8)
    Write-Host "手機 App：$($m.Groups[1].Value)+$($m.Groups[2].Value) → $App+$code（記得重新編譯 APK）"
}
if (-not $Version -and -not $App) { Write-Host "目前版本：$current" }
