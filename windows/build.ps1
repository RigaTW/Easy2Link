# 打包 Easy2Link Windows 安裝檔：windows\dist\Easy2LinkSetup.exe
#   -Rebuild：同一個版本號再編譯一次（只在這個版本還沒裝到任何電腦時使用）
param(
    [string]$Work = (Join-Path $env:TEMP 'emuremote-build'),
    [switch]$Rebuild
)
$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
$Agent = Join-Path $Root 'agent'
$Dist = Join-Path $PSScriptRoot 'dist'
$Stage = Join-Path $Work 'stage'
$Pkg = Join-Path $Work 'pkg'

Write-Host '== 檢查版本號'
$ver = @{
    'agent\src\server.js'           = [regex]::Match([IO.File]::ReadAllText("$Agent\src\server.js"), "VERSION = '([\d.]+)'").Groups[1].Value
    'installer\install.ps1'         = [regex]::Match([IO.File]::ReadAllText("$PSScriptRoot\installer\install.ps1"), "\`$Version = '([\d.]+)'").Groups[1].Value
    'tray\Easy2Link.cs'             = [regex]::Match([IO.File]::ReadAllText("$PSScriptRoot\tray\Easy2Link.cs"), 'AssemblyVersion\("([\d.]+)\.0"\)').Groups[1].Value
}
$Version = $ver['agent\src\server.js']
if (@($ver.Values | Sort-Object -Unique).Count -ne 1) {
    throw ("三個地方的版本號不一樣：" + (($ver.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '、') + "。請用 windows\set-version.ps1 一起改")
}
# 同群組的電腦只會從「版本號比較新」的電腦拿更新：同一個版本號重新編譯，已經拿過這個版本的電腦不會再更新
$lastManifest = Join-Path $Dist 'release\manifest.json'
if ((Test-Path $lastManifest) -and -not $Rebuild) {
    $last = ((Get-Content $lastManifest -Raw -Encoding UTF8 | ConvertFrom-Json).body | ConvertFrom-Json).version
    if ($last -eq $Version) {
        throw "版本 $Version 已經編譯過了，可能已經傳到其他電腦（它們不會再拿同版本的新內容）。`n請先換版本號：powershell -File windows\set-version.ps1 -Next`n確定這個版本還沒裝到任何電腦，才加 -Rebuild 重新編譯。"
    }
}
Write-Host "   版本 $Version"

Write-Host '== 檢查英文訊息對照表'
# 電腦傳出的中文訊息在手機和網頁上翻成英文：三份要一樣（改 agent\public\msgs.en.json 後複製過去）
$msgs = Join-Path $Agent 'public\msgs.en.json'
$null = Get-Content $msgs -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($copy in "$Root\app\assets\msgs.en.json", "$Root\docs\v\msgs.en.json") {
    if (-not (Test-Path $copy) -or (Get-FileHash $copy).Hash -ne (Get-FileHash $msgs).Hash) {
        throw "$copy 和 agent\public\msgs.en.json 不一樣：請複製過去（手機 App 也要重新編譯）"
    }
}

Write-Host '== 確認更新簽章金鑰'
& node (Join-Path $PSScriptRoot 'sign-manifest.mjs') --ensure-key
if ($LASTEXITCODE -ne 0) { throw '更新簽章金鑰有問題' }

Write-Host '== 準備 adb'
$AdbDir = Join-Path $Agent 'vendor\adb'
if (-not (Test-Path (Join-Path $AdbDir 'adb.exe'))) {
    # adb 不放進原始碼庫，第一次打包時從 Google 官方下載 Android SDK Platform-Tools
    $zip = Join-Path $env:TEMP 'platform-tools-windows.zip'
    $tmp = Join-Path $env:TEMP 'platform-tools-extract'
    Invoke-WebRequest 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' -OutFile $zip -UseBasicParsing
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
    Expand-Archive $zip $tmp
    New-Item -ItemType Directory -Force $AdbDir | Out-Null
    foreach ($f in 'adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll', 'NOTICE.txt') { Copy-Item (Join-Path $tmp "platform-tools\$f") $AdbDir }
    Remove-Item $zip, $tmp -Recurse -Force
}

Write-Host '== 產生圖示'
& (Join-Path $PSScriptRoot 'make-icons.ps1') -Root $Root

Write-Host '== 清理暫存'
if (Test-Path $Work) { Remove-Item $Work -Recurse -Force }
New-Item -ItemType Directory -Force $Stage, $Pkg, $Dist | Out-Null

Write-Host '== 準備 WebView2 元件'
# 控制台視窗用 WebView2（Windows 內建的 Edge 核心）；SDK 從 NuGet 下載固定版本
$Wv2Ver = '1.0.4370.26'
$Wv2Sha = '1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4'
$Wv2Dir = Join-Path $PSScriptRoot "tray\vendor\webview2-$Wv2Ver"
if (-not (Test-Path (Join-Path $Wv2Dir 'WebView2Loader.dll'))) {
    $nupkg = Join-Path $env:TEMP "webview2-$Wv2Ver.zip"
    $tmp = Join-Path $env:TEMP 'webview2-extract'
    Invoke-WebRequest "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$Wv2Ver/microsoft.web.webview2.$Wv2Ver.nupkg" -OutFile $nupkg -UseBasicParsing
    if ((Get-FileHash $nupkg -Algorithm SHA256).Hash.ToLower() -ne $Wv2Sha) { throw 'WebView2 SDK 的 SHA-256 不符' }
    if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
    Expand-Archive $nupkg $tmp
    New-Item -ItemType Directory -Force $Wv2Dir | Out-Null
    Copy-Item "$tmp\lib\net462\Microsoft.Web.WebView2.Core.dll", "$tmp\lib\net462\Microsoft.Web.WebView2.WinForms.dll", "$tmp\runtimes\win-x64\native\WebView2Loader.dll", "$tmp\LICENSE.txt" $Wv2Dir
    Remove-Item $nupkg, $tmp -Recurse -Force
}

Write-Host '== 編譯工作列程式'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 `
    "/win32icon:$PSScriptRoot\tray\Easy2Link.ico" `
    "/resource:$PSScriptRoot\tray\Easy2Link.ico,Easy2Link.ico" `
    "/out:$Stage\Easy2Link.exe" `
    /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    "/r:$Wv2Dir\Microsoft.Web.WebView2.Core.dll" "/r:$Wv2Dir\Microsoft.Web.WebView2.WinForms.dll" `
    "$PSScriptRoot\tray\Easy2Link.cs"
if ($LASTEXITCODE -ne 0) { throw 'C# 編譯失敗' }
foreach ($f in 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll') { Copy-Item (Join-Path $Wv2Dir $f) $Stage }
Copy-Item (Join-Path $Wv2Dir 'LICENSE.txt') "$Stage\WebView2-LICENSE.txt"

Write-Host '== 編譯螢幕擷取程式'
# winexe：不開主控台視窗（系統管理員模式由排程工作啟動時，主控台程式會跳出命令字元視窗）；stdin/stdout 照樣能用
# 系統管理員模式、高畫質的權限是認這個檔案的雜湊：每次重新編譯雜湊都會變，使用者就得在那台電腦前再按一次「是」。
# 所以原始碼沒改就沿用上次編譯好的檔案。
$ScreenSrc = [IO.File]::ReadAllText("$PSScriptRoot\screen\Screen.cs").Replace("`r`n", "`n")
$ScreenKey = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($ScreenSrc))).Replace('-', '').Substring(0, 16).ToLower()
$ScreenExe = "$PSScriptRoot\dist\screen-cache\$ScreenKey.exe"
if (Test-Path $ScreenExe) {
    Write-Host '   原始碼沒有改，沿用上次編譯的檔案'
} else {
    New-Item -ItemType Directory -Force (Split-Path $ScreenExe) | Out-Null
    & $csc /nologo /target:winexe /platform:x64 /unsafe /optimize+ /codepage:65001 `
        "/out:$ScreenExe" `
        /r:System.Windows.Forms.dll /r:System.Drawing.dll `
        "/r:$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationClient.dll" "/r:$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationTypes.dll" `
        "$PSScriptRoot\screen\Screen.cs"
    if ($LASTEXITCODE -ne 0) { throw '螢幕擷取程式編譯失敗' }
}
Copy-Item $ScreenExe "$Agent\vendor\e2l-screen.exe" -Force

Write-Host '== 準備執行環境'
$node = (Get-Command node).Source
New-Item -ItemType Directory -Force "$Stage\runtime\adb" | Out-Null
Copy-Item $node "$Stage\runtime\node.exe"
Copy-Item "$Agent\vendor\adb\*" "$Stage\runtime\adb\"

Write-Host '== 複製程式'
New-Item -ItemType Directory -Force "$Stage\agent\vendor" | Out-Null
Copy-Item "$Agent\package.json" "$Stage\agent\"
Copy-Item "$Agent\src" "$Stage\agent\src" -Recurse
Copy-Item "$Agent\public" "$Stage\agent\public" -Recurse
Copy-Item "$Agent\vendor\scrcpy-server" "$Stage\agent\vendor\"
Copy-Item "$Agent\vendor\e2l-screen.exe" "$Stage\agent\vendor\"
robocopy "$Agent\node_modules" "$Stage\agent\node_modules" /E /XF *.map *.d.ts *.md /NFL /NDL /NJH /NJS | Out-Null
Copy-Item "$PSScriptRoot\tray\Easy2Link.ico" "$Stage\"
Copy-Item "$PSScriptRoot\installer\uninstall.ps1" "$Stage\"
Copy-Item "$PSScriptRoot\installer\THIRD-PARTY.txt" "$Stage\"

Write-Host '== 壓縮'
Compress-Archive -Path "$Stage\*" -DestinationPath "$Pkg\payload.zip" -CompressionLevel Optimal
Copy-Item "$PSScriptRoot\installer\install.ps1" "$Pkg\"

Write-Host '== Linux 版'
$LinuxStage = Join-Path $Work 'linux\easy2link'
New-Item -ItemType Directory -Force "$LinuxStage\agent\vendor", "$LinuxStage\linux" | Out-Null
Copy-Item "$Agent\package.json" "$LinuxStage\agent\"
Copy-Item "$Agent\src" "$LinuxStage\agent\src" -Recurse
Copy-Item "$Agent\public" "$LinuxStage\agent\public" -Recurse
Copy-Item "$Agent\vendor\scrcpy-server" "$LinuxStage\agent\vendor\"
robocopy "$Agent\node_modules" "$LinuxStage\agent\node_modules" /E /XF *.map *.d.ts *.md /NFL /NDL /NJH /NJS | Out-Null
Copy-Item "$Root\linux\install.sh", "$Root\linux\open.sh", "$Root\linux\uninstall.sh", "$Root\linux\icon.png" "$LinuxStage\linux\"
$LinuxDist = Join-Path $Root 'linux\dist'
New-Item -ItemType Directory -Force $LinuxDist | Out-Null
& tar.exe -czf "$Pkg\Easy2Link-linux.tar.gz" -C (Join-Path $Work 'linux') easy2link
if ($LASTEXITCODE -ne 0) { throw 'Linux 版打包失敗' }
Copy-Item "$Pkg\Easy2Link-linux.tar.gz" $LinuxDist -Force

Write-Host '== 手機 App 與更新清單'
$apk = Join-Path $Root 'app\dist\Easy2Link-arm64.apk'
if (Test-Path $apk) { Copy-Item $apk "$Pkg\" } else { Write-Host '   （找不到 app\dist\Easy2Link-arm64.apk，這次不附手機 App）' }
& node (Join-Path $PSScriptRoot 'sign-manifest.mjs') $Pkg
if ($LASTEXITCODE -ne 0) { throw '更新清單簽章失敗' }
$pkgFiles = @(Get-ChildItem $Pkg -File | ForEach-Object Name)
# GitHub Release 要上傳的檔案（簽章過的 manifest.json 和各平台檔案），已安裝的電腦會從這裡自動更新
$ReleaseDir = Join-Path $Dist 'release'
if (Test-Path $ReleaseDir) { Remove-Item $ReleaseDir -Recurse -Force }
New-Item -ItemType Directory -Force $ReleaseDir | Out-Null
Copy-Item "$Pkg\*" $ReleaseDir
$fileList = (0..($pkgFiles.Count - 1) | ForEach-Object { "FILE$_=`"$($pkgFiles[$_])`"" }) -join "`r`n"
$fileRefs = (0..($pkgFiles.Count - 1) | ForEach-Object { "%FILE$_%=" }) -join "`r`n"

Write-Host '== 製作安裝檔（IExpress）'
$out = Join-Path $Dist 'Easy2LinkSetup.exe'
if (Test-Path $out) { Remove-Item $out -Force }
$sed = @"
[Version]
Class=IEXPRESS
SEDVersion=3
[Options]
PackagePurpose=InstallApp
ShowInstallProgramWindow=1
HideExtractAnimation=0
UseLongFileName=1
InsideCompressed=0
CAB_FixedSize=0
CAB_ResvCodeSigning=0
RebootMode=N
InstallPrompt=%InstallPrompt%
DisplayLicense=%DisplayLicense%
FinishMessage=%FinishMessage%
TargetName=%TargetName%
FriendlyName=%FriendlyName%
AppLaunched=%AppLaunched%
PostInstallCmd=%PostInstallCmd%
AdminQuietInstCmd=%AdminQuietInstCmd%
UserQuietInstCmd=%UserQuietInstCmd%
SourceFiles=SourceFiles
[Strings]
InstallPrompt=
DisplayLicense=
FinishMessage=
TargetName=$out
FriendlyName=Easy2Link Setup
AppLaunched=powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File install.ps1
PostInstallCmd=<None>
AdminQuietInstCmd=
UserQuietInstCmd=
$fileList
[SourceFiles]
SourceFiles0=$Pkg\
[SourceFiles0]
$fileRefs
"@
$sedFile = Join-Path $Work 'setup.sed'
[System.IO.File]::WriteAllText($sedFile, $sed, [System.Text.Encoding]::Default)
$p = Start-Process iexpress.exe -ArgumentList '/N', '/Q', $sedFile -Wait -PassThru
if (-not (Test-Path $out)) { throw "IExpress 失敗（代碼 $($p.ExitCode)）" }

$mb = '{0:N1}' -f ((Get-Item $out).Length / 1MB)
Write-Host "== 完成：$out（$mb MB）"
exit 0
