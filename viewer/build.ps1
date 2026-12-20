# Easy2Link 高畫質觀看程式（以 Moonlight 為基礎，GPL-3.0）的建置腳本。
# 取得 moonlight-qt 固定版本的原始碼、套用 easy2link.patch、編譯，打包成 windows\dist\viewer\e2l-viewer-<版本>.zip。
#
# 需要：Visual Studio 2026 Build Tools（C++）、Qt 6.12（MSVC 64 位元），見 viewer\README.md。
# 用法：powershell -ExecutionPolicy Bypass -File viewer\build.ps1 [-Work D:\e2l-build] [-Qt D:\e2l-build\Qt\6.12.0\msvc2022_64]
param(
    [string]$Work = 'D:\e2l-build',
    [string]$Qt = 'D:\e2l-build\Qt\6.12.0\msvc2022_64'
)
$ErrorActionPreference = 'Stop'

$Upstream = 'https://github.com/moonlight-stream/moonlight-qt.git'
$Tag = 'v6.2.0'
$Version = '6.2.0-e2l.9'   # 改了 patch 就加一

$Root = Split-Path $PSScriptRoot -Parent
$Src = Join-Path $Work 'moonlight-qt'
$Build = Join-Path $Work 'out\build'
$Deploy = Join-Path $Work 'out\deploy'
$Dist = Join-Path $Root 'windows\dist\viewer'

if (-not (Test-Path "$Qt\bin\qmake.exe")) { throw "找不到 Qt：$Qt" }
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw '找不到 Visual Studio C++ 建置工具' }

Write-Host '== 原始碼'
if (-not (Test-Path $Src)) {
    git clone --depth 1 --branch $Tag --recurse-submodules --shallow-submodules $Upstream $Src
    if ($LASTEXITCODE -ne 0) { throw 'git clone 失敗' }
}
# 回到乾淨的官方版本再套用修改（換行用 LF，和 patch 一致）
git -C $Src config core.autocrlf false
git -C $Src checkout -q -f $Tag
git -C $Src clean -q -fd app
Remove-Item (Join-Path $Src '.git\index') -Force
git -C $Src reset -q --hard $Tag
git -C $Src -c core.autocrlf=false apply --whitespace=nowarn (Join-Path $PSScriptRoot 'easy2link.patch')
if ($LASTEXITCODE -ne 0) { throw '套用 easy2link.patch 失敗' }
Copy-Item (Join-Path $Root 'windows\tray\Easy2Link.ico') (Join-Path $Src 'app\easy2link.ico') -Force
# 連線畫面用的圖示（和控制台同一張）
Copy-Item (Join-Path $Root 'agent\public\icon.png') (Join-Path $Src 'app\res\e2l-icon.png') -Force
if (-not (Test-Path (Join-Path $Src 'libs\windows\lib\x64'))) {
    Write-Host '== 下載 Moonlight 的預先編譯相依元件（FFmpeg、SDL 等）'
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Src 'setup-deps.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'setup-deps 失敗' }
}

Write-Host '== 編譯'
# 圖檔換了 nmake 不會發現（只看 .rc 的時間），所以每次都重編圖示資源
Remove-Item (Join-Path $Build 'app\release\Moonlight_resource.res'), (Join-Path $Build 'app\release\Moonlight.exe') -ErrorAction SilentlyContinue
# 乾淨的 PATH：使用者 PATH 裡若有多了引號的項目，vcvarsall.bat 會解析錯誤
$cmd = @"
@echo off
set "PATH=%SystemRoot%\system32;%SystemRoot%;%SystemRoot%\System32\Wbem;%SystemRoot%\System32\WindowsPowerShell\v1.0;${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer"
call "$vs\VC\Auxiliary\Build\vcvarsall.bat" amd64 >nul || exit /b 1
set "PATH=$Qt\bin;%PATH%"
if not exist "$Build" mkdir "$Build"
cd /d "$Build" || exit /b 2
qmake.exe "$Src\moonlight-qt.pro" || exit /b 3
set CL=/MP
nmake /nologo release || exit /b 4
if exist "$Deploy" rmdir /s /q "$Deploy"
mkdir "$Deploy"
copy /y "$Src\libs\windows\lib\x64\*.dll" "$Deploy" >nul || exit /b 5
copy /y "$Build\AntiHooking\release\AntiHooking.dll" "$Deploy" >nul || exit /b 6
copy /y "$Src\app\SDL_GameControllerDB\gamecontrollerdb.txt" "$Deploy" >nul
windeployqt.exe --dir "$Deploy" --release --qmldir "$Src\app\gui" --no-opengl-sw --no-sql --no-system-d3d-compiler --no-system-dxc-compiler --skip-plugin-types qmltooling,generic --no-ffmpeg --no-quickcontrols2fusion --no-quickcontrols2imagine --no-quickcontrols2universal --no-quickcontrols2fusionstyleimpl --no-quickcontrols2imaginestyleimpl --no-quickcontrols2universalstyleimpl --no-quickcontrols2windowsstyleimpl --no-quickcontrols2fluentwinui3styleimpl "$Build\app\release\Moonlight.exe" >nul || exit /b 7
copy /y "$Build\app\release\Moonlight.exe" "$Deploy" >nul || exit /b 8
"@
$cmdFile = Join-Path $Work 'e2l-viewer-build.cmd'
[IO.File]::WriteAllText($cmdFile, $cmd, [Text.Encoding]::Default)
& cmd.exe /c $cmdFile
if ($LASTEXITCODE -ne 0) { throw "編譯失敗（$LASTEXITCODE）" }

Write-Host '== 打包'
# 不用 Discord（app.pro 已經關掉，但預先編譯的相依元件裡有這個檔）
Remove-Item (Join-Path $Deploy 'discord-rpc.dll') -ErrorAction SilentlyContinue
# 設定（配對金鑰等）存在程式資料夾裡，不寫登錄檔
New-Item -ItemType File -Force (Join-Path $Deploy 'portable.dat') | Out-Null
Copy-Item (Join-Path $Src 'LICENSE') (Join-Path $Deploy 'LICENSE.txt') -Force
@"
Easy2Link 高畫質觀看程式 $Version

以 Moonlight（https://github.com/moonlight-stream/moonlight-qt）$Tag 修改，依 GNU General Public License v3.0 授權（全文見 LICENSE.txt）。
修改內容與建置方式：https://github.com/RigaTW/Easy2Link 的 viewer 資料夾（easy2link.patch、build.ps1）。
內含的 Qt、FFmpeg、SDL 等元件的授權，見 Moonlight 原始碼與各元件的官方網站。
"@ | Set-Content (Join-Path $Deploy 'SOURCE.txt') -Encoding UTF8

New-Item -ItemType Directory -Force $Dist | Out-Null
$zip = Join-Path $Dist "e2l-viewer-$Version.zip"
if (Test-Path $zip) { Remove-Item $zip }
Compress-Archive -Path "$Deploy\*" -DestinationPath $zip -CompressionLevel Optimal
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$size = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host "== 完成：$zip（$size MB）"
Write-Host "   sha256 $hash"
