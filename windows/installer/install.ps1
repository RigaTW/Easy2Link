# Easy2Link 安裝程式（由 Easy2LinkSetup.exe 解壓後執行，裝在目前使用者底下，不需要系統管理員）
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$Target = Join-Path $env:LOCALAPPDATA 'Programs\Easy2Link'
$Version = '0.9.39'
$OldTarget = Join-Path $env:LOCALAPPDATA 'Programs\EmuRemote'   # 改名前的安裝位置

function Show-Msg($text, $icon = 'Information') {
    if ($Quiet) { Write-Host $text; return }
    [System.Windows.Forms.MessageBox]::Show($text, 'Easy2Link 安裝', 'OK', $icon) | Out-Null
}

try {
    # 1. 停掉舊版（包含改名前的 EmuRemote）
    Get-Process Easy2Link, EmuRemote -ErrorAction SilentlyContinue | Stop-Process -Force
    Get-Process node, adb -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Target\*" -or $_.Path -like "$OldTarget\*" } | Stop-Process -Force
    # 一般權限的 e2l-screen（例如區網高畫質替串流視窗改標題的）會佔著檔案，也要停掉；系統管理員權限的讀不到路徑，不會被選到
    Get-Process e2l-screen -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Target\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    # 等舊程式完全結束（還沒結束就搬設定，舊程式可能把群組寫回舊資料夾）
    for ($i = 0; $i -lt 20; $i++) {
        # e2l-screen：系統管理員模式啟動的擷取程式結束不了，但 Easy2Link 一關就會自己結束（佔著檔案會無法更新）
        $left = @(Get-Process Easy2Link, EmuRemote, e2l-screen -ErrorAction SilentlyContinue) + @(Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Target\*" -or $_.Path -like "$OldTarget\*" })
        if ($left.Count -eq 0) { break }
        Start-Sleep -Milliseconds 300
    }
    Start-Sleep -Milliseconds 500

    # 1b. 改名前的 EmuRemote：移除捷徑、開機啟動、「新增或移除程式」項目和程式資料夾；
    #     設定檔搬到新資料夾，群組、好友、分享都保留
    Remove-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'EmuRemote' -ErrorAction SilentlyContinue
    Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\EmuRemote' -Recurse -ErrorAction SilentlyContinue
    foreach ($f in 'Programs', 'Desktop') { Remove-Item (Join-Path ([Environment]::GetFolderPath($f)) 'EmuRemote.lnk') -ErrorAction SilentlyContinue }
    if (Test-Path $OldTarget) { Remove-Item $OldTarget -Recurse -Force -ErrorAction SilentlyContinue }
    $oldData = Join-Path $env:APPDATA 'EmuRemote'
    $newData = Join-Path $env:APPDATA 'Easy2Link'
    # 用複製（不搬走）：舊資料留著當備份；程式啟動時若新設定沒有群組，會自動從舊設定找回
    if ((Test-Path "$oldData\config.json") -and -not (Test-Path "$newData\config.json")) {
        New-Item -ItemType Directory -Force $newData | Out-Null
        Copy-Item "$oldData\*" $newData -Recurse -Force
    }

    # 2. 解壓縮程式檔
    if (Test-Path $Target) {
        # 只清空資料夾內容：別的程式（例如在這裡啟動過的 adb）可能還佔著資料夾本身，刪資料夾會失敗
        foreach ($d in 'agent', 'runtime') { if (Test-Path "$Target\$d") { Get-ChildItem "$Target\$d" -Force | Remove-Item -Recurse -Force } }
    }
    New-Item -ItemType Directory -Force $Target | Out-Null
    Expand-Archive -Path (Join-Path $PSScriptRoot 'payload.zip') -DestinationPath $Target -Force

    $exe = Join-Path $Target 'Easy2Link.exe'

    # 2b. 更新檔：整包留下來，之後自動傳給同群組的其他電腦（Windows、Linux）和手機
    $manifest = Join-Path $PSScriptRoot 'manifest.json'
    if (Test-Path $manifest) {
        $upd = Join-Path $Target 'update'
        if (Test-Path $upd) { Remove-Item $upd -Recurse -Force }
        New-Item -ItemType Directory -Force $upd | Out-Null
        $names = @('manifest.json') + @(((Get-Content $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).body | ConvertFrom-Json).files.PSObject.Properties.Name)
        foreach ($n in $names) {
            $f = Join-Path $PSScriptRoot $n
            if (Test-Path $f) { Copy-Item $f $upd -Force }
        }
    }

    # 圖示放在帶版本號的檔名：Windows 依「路徑」快取圖示，換檔名才會讀到新圖示
    $iconDir = Join-Path $Target 'icons'
    if (Test-Path $iconDir) { Remove-Item $iconDir -Recurse -Force }
    New-Item -ItemType Directory -Force $iconDir | Out-Null
    $icon = Join-Path $iconDir "Easy2Link-$Version.ico"
    if (Test-Path "$Target\Easy2Link.ico") { Copy-Item "$Target\Easy2Link.ico" $icon -Force } else { $icon = "$exe,0" }

    # 3. 捷徑
    $shell = New-Object -ComObject WScript.Shell
    $startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Easy2Link.lnk'
    $desktop = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Easy2Link.lnk'
    foreach ($lnk in $startMenu, $desktop) {
        $s = $shell.CreateShortcut($lnk)
        $s.TargetPath = $exe
        $s.WorkingDirectory = $Target
        $s.IconLocation = $icon
        $s.Description = 'Easy2Link 模擬器遠端'
        $s.Save()
    }
    # 換新圖示後，請 Windows 重新整理圖示快取（不然捷徑、工作列還會顯示舊圖示）
    try { Start-Process ie4uinit.exe -ArgumentList '-show' -WindowStyle Hidden -Wait -ErrorAction Stop } catch {}

    # 4. 開機自動啟動
    Set-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'Easy2Link' -Value "`"$exe`" --silent"

    # 5. 「新增或移除程式」的項目
    $un = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Easy2Link'
    New-Item -Force $un | Out-Null
    $uninstallCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Target\uninstall.ps1`""
    Set-ItemProperty $un -Name DisplayName -Value 'Easy2Link'
    Set-ItemProperty $un -Name DisplayVersion -Value $Version
    Set-ItemProperty $un -Name Publisher -Value 'Easy2Link'
    Set-ItemProperty $un -Name DisplayIcon -Value ($icon -replace ',0$', '')
    Set-ItemProperty $un -Name InstallLocation -Value $Target
    Set-ItemProperty $un -Name UninstallString -Value $uninstallCmd
    Set-ItemProperty $un -Name NoModify -Value 1 -Type DWord
    Set-ItemProperty $un -Name NoRepair -Value 1 -Type DWord

    # 6. 防火牆（讓手機和其他電腦連得進來；需要系統管理員同意一次）
    $node = Join-Path $Target 'runtime\node.exe'
    $hasRule = $false
    try { $hasRule = [bool](Get-NetFirewallRule -DisplayName 'Easy2Link' -ErrorAction SilentlyContinue) } catch {}
    if (-not $hasRule -and -not $Quiet) {
        $ans = [System.Windows.Forms.MessageBox]::Show(
            "要讓手機和家裡其他電腦連到這台電腦，需要在 Windows 防火牆開放 Easy2Link。`n`n按「是」之後 Windows 會詢問系統管理員權限。",
            'Easy2Link 安裝', 'YesNo', 'Question')
        if ($ans -eq 'Yes') {
            $cmd = "Remove-NetFirewallRule -DisplayName 'EmuRemote' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Easy2Link' -Direction Inbound -Program '$node' -Action Allow -Profile Any | Out-Null"
            try {
                Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd
            } catch {
                Show-Msg "沒有開放防火牆。之後第一次有裝置連進來時，Windows 會再詢問一次。" 'Warning'
            }
        }
    }

    # 7. 啟動
    if ($Quiet) { Start-Process $exe -ArgumentList '--silent' } else { Start-Process $exe }
    Show-Msg "Easy2Link 安裝完成，已在背景執行。`n`n雙擊工作列右下角的 Easy2Link 圖示可以開啟控制台。`n第一台電腦請在控制台「建立群組」；其他電腦和手機按「加入群組」，用配對碼或 QR Code 綁定。"
} catch {
    Show-Msg ("安裝失敗：" + $_.Exception.Message) 'Error'
    exit 1
}
