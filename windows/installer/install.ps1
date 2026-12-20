# Easy2Link 安裝程式（由 Easy2LinkSetup.exe 解壓後執行，裝在目前使用者底下，不需要系統管理員）
param([switch]$Quiet)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
# 跟隨 Windows 顯示語言：中文顯示中文，其他語言顯示英文
$Zh = (Get-UICulture).TwoLetterISOLanguageName -eq 'zh'
function T($zh, $en) { if ($Zh) { $zh } else { $en } }
$Target = Join-Path $env:LOCALAPPDATA 'Programs\Easy2Link'
$Version = '0.9.61'
$OldTarget = Join-Path $env:LOCALAPPDATA 'Programs\EmuRemote'   # 改名前的安裝位置

# 安裝紀錄：自動更新沒有畫面，出問題時看這個檔案
$DataDir = Join-Path $env:APPDATA 'Easy2Link'
$LogFile = Join-Path $DataDir 'install.log'
function Write-Log($text) {
    try {
        New-Item -ItemType Directory -Force $DataDir | Out-Null
        if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 512KB) { Remove-Item $LogFile -Force }
        Add-Content $LogFile ('[{0:MM-dd HH:mm:ss}] {1}' -f (Get-Date), ($text -replace '\s*\n\s*', ' ')) -Encoding UTF8
    } catch {}
}

# ---- 換檔案：先解壓到旁邊，只換有變的檔案；舊檔先改名留著，任何一步失敗就全部換回去 ----
function Get-Hash($file) {
    $h = [Security.Cryptography.SHA256]::Create()
    $f = New-Object IO.FileStream($file, 'Open', 'Read', 'ReadWrite, Delete')
    try { [BitConverter]::ToString($h.ComputeHash($f)) } finally { $f.Dispose(); $h.Dispose() }
}
# 列出要換的（put）和新版已經沒有的（drop），都是相對路徑
function Get-Plan($new, $target) {
    $put = @(); $drop = @()
    foreach ($f in Get-ChildItem -LiteralPath $new -Recurse -File -Force) {
        $rel = $f.FullName.Substring($new.Length + 1)
        $dst = Join-Path $target $rel
        if ([IO.File]::Exists($dst) -and (New-Object IO.FileInfo($dst)).Length -eq $f.Length -and (Get-Hash $dst) -eq (Get-Hash $f.FullName)) { continue }
        $put += $rel
    }
    foreach ($d in 'agent', 'runtime') {
        $dir = Join-Path $target $d
        if (-not (Test-Path -LiteralPath $dir)) { continue }
        foreach ($f in Get-ChildItem -LiteralPath $dir -Recurse -File -Force) {
            $rel = $f.FullName.Substring($target.Length + 1)
            if (-not [IO.File]::Exists((Join-Path $new $rel))) { $drop += $rel }
        }
    }
    @{ put = $put; drop = $drop }
}
# 檔案可能還被佔用一下下（防毒掃描、剛結束的程式），最多試 $seconds 秒
function Move-File($from, $to, $seconds = 15) {
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to)) | Out-Null
    $until = (Get-Date).AddSeconds($seconds)
    while ($true) {
        try { [IO.File]::Move($from, $to); return }
        catch {
            if ((Get-Date) -gt $until) { throw (T "無法替換 $from（$($_.Exception.InnerException.Message)）" "Couldn't replace $from ($($_.Exception.InnerException.Message))") }
            Start-Sleep -Milliseconds 300
        }
    }
}
function Invoke-Swap($new, $target, $old, $plan, $seconds = 15) {
    $done = New-Object Collections.ArrayList
    try {
        foreach ($rel in $plan.put) {
            $dst = Join-Path $target $rel
            $had = [IO.File]::Exists($dst)
            if ($had) { Move-File $dst (Join-Path $old $rel) $seconds }
            $done.Add(@{ rel = $rel; had = $had }) | Out-Null
            Move-File (Join-Path $new $rel) $dst $seconds
        }
    } catch {
        $err = $_.Exception.Message
        $bad = 0
        for ($i = $done.Count - 1; $i -ge 0; $i--) {
            $dst = Join-Path $target $done[$i].rel
            try {
                # 新檔先搬回暫存再換回舊檔（正在執行的檔案不能刪，但可以改名）
                if ([IO.File]::Exists($dst)) { Move-File $dst (Join-Path "$old-undo" $done[$i].rel) 5 }
                if ($done[$i].had) { Move-File (Join-Path $old $done[$i].rel) $dst 5 }
            } catch { $bad++; Write-Log "還原 $($done[$i].rel) 失敗：$($_.Exception.Message)" }
        }
        if ($bad) { throw (T "$err；另外有 $bad 個檔案沒有還原成功，請重新安裝" "$err; $bad more files couldn't be restored. Reinstall Easy2Link") }
        throw (T "$err；已還原成原來的版本" "$err; the previous version was restored")
    }
    # 新版用不到的舊檔：清不掉也不影響，下次安裝再清
    foreach ($rel in $plan.drop) {
        try { Move-File (Join-Path $target $rel) (Join-Path $old $rel) 1 } catch { Write-Log "舊檔先留著：$rel" }
    }
}
# 不影響使用的步驟（捷徑、圖示…）失敗就記下來，繼續裝完
function Exit-Lock { if ($script:mutex) { try { $script:mutex.ReleaseMutex() } catch {}; $script:mutex = $null } }
function Invoke-Step($name, [scriptblock]$do) {
    try { . $do } catch { Write-Log "$name 失敗（不影響使用）：$($_.Exception.Message)" }
}

function Show-Msg($text, $icon = 'Information') {
    Write-Log $text
    if ($Quiet) { return }
    [System.Windows.Forms.MessageBox]::Show($text, (T 'Easy2Link 安裝' 'Easy2Link setup'), 'OK', $icon) | Out-Null
}

$exe = Join-Path $Target 'Easy2Link.exe'
$stopped = $false
$mutex = $null
$new = $null
$icon = "$exe,0"
try {
    # 同時只能有一個安裝程式（自動更新和手動安裝可能撞在一起）
    $mutex = New-Object Threading.Mutex($false, 'Easy2Link.Install')
    $got = $false
    try { $got = $mutex.WaitOne(180000) } catch [Threading.AbandonedMutexException] { $got = $true }
    if (-not $got) { $mutex = $null; throw (T '另一個 Easy2Link 安裝程式還在執行，請稍後再試' 'Another Easy2Link installer is still running. Try again later') }

    # 0. 舊版還在執行時就先解壓縮、比對，真正停下來的時間只剩換檔案那幾秒
    Write-Log "開始安裝 $Version"
    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
    $new = Join-Path $Target ".new-$stamp"
    $old = Join-Path $Target ".old-$stamp"
    New-Item -ItemType Directory -Force $Target | Out-Null
    Get-ChildItem -LiteralPath $Target -Directory -Force | Where-Object { $_.Name -like '.new-*' -or $_.Name -like '.old-*' } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $PSScriptRoot 'payload.zip'), $new)
    foreach ($f in 'Easy2Link.exe', 'runtime\node.exe', 'agent\src\server.js') {
        if (-not (Test-Path -LiteralPath (Join-Path $new $f))) { throw (T "安裝檔不完整（少了 $f），請重新下載" "The installer is incomplete ($f is missing). Download it again") }
    }
    $plan = Get-Plan $new $Target
    Write-Log "準備好了：要換 $($plan.put.Count) 個檔案、移除 $($plan.drop.Count) 個"

    # 1. 停掉舊版（包含改名前的 EmuRemote）
    $stopped = $true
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

    # 2. 換程式檔（失敗會自動換回舊版）
    Invoke-Swap $new $Target $old $plan
    Write-Log '程式檔已換好'
    Remove-Item -LiteralPath $new, $old -Recurse -Force -ErrorAction SilentlyContinue

    # 2b. 更新檔：整包留下來，之後自動傳給同群組的其他電腦（Windows、Linux）和手機
    Invoke-Step '保留更新檔' {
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
    }

    # 圖示放在帶版本號的檔名：Windows 依「路徑」快取圖示，換檔名才會讀到新圖示
    Invoke-Step '圖示' {
        $script:icon = "$exe,0"
        $iconDir = Join-Path $Target 'icons'
        if (Test-Path $iconDir) { Remove-Item $iconDir -Recurse -Force }
        New-Item -ItemType Directory -Force $iconDir | Out-Null
        $ico = Join-Path $iconDir "Easy2Link-$Version.ico"
        if (Test-Path "$Target\Easy2Link.ico") { Copy-Item "$Target\Easy2Link.ico" $ico -Force; $script:icon = $ico }
    }

    # 3. 捷徑
    Invoke-Step '捷徑' {
        $shell = New-Object -ComObject WScript.Shell
        $startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Easy2Link.lnk'
        $desktop = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Easy2Link.lnk'
        foreach ($lnk in $startMenu, $desktop) {
            $s = $shell.CreateShortcut($lnk)
            $s.TargetPath = $exe
            $s.WorkingDirectory = $Target
            $s.IconLocation = $icon
            $s.Description = (T 'Easy2Link 模擬器遠端' 'Easy2Link emulator remote')
            $s.Save()
        }
        # 換新圖示後，請 Windows 重新整理圖示快取（不然捷徑、工作列還會顯示舊圖示）
        try { Start-Process ie4uinit.exe -ArgumentList '-show' -WindowStyle Hidden -Wait -ErrorAction Stop } catch {}
    }

    # 4. 開機自動啟動
    Invoke-Step '開機自動啟動' {
        Set-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'Easy2Link' -Value "`"$exe`" --silent"
    }

    # 5. 「新增或移除程式」的項目
    Invoke-Step '「新增或移除程式」項目' {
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
    }

    # 6. 防火牆（讓手機和其他電腦連得進來；需要系統管理員同意一次）
    $node = Join-Path $Target 'runtime\node.exe'
    $hasRule = $false
    try { $hasRule = [bool](Get-NetFirewallRule -DisplayName 'Easy2Link' -ErrorAction SilentlyContinue) } catch {}
    if (-not $hasRule -and -not $Quiet) {
        $ans = [System.Windows.Forms.MessageBox]::Show(
            (T "要讓手機和家裡其他電腦連到這台電腦，需要在 Windows 防火牆開放 Easy2Link。`n`n按「是」之後 Windows 會詢問系統管理員權限。" "To let your phone and other home PCs connect to this computer, Easy2Link needs to be allowed through Windows Firewall.`n`nAfter you press Yes, Windows will ask for administrator permission."),
            (T 'Easy2Link 安裝' 'Easy2Link setup'), 'YesNo', 'Question')
        if ($ans -eq 'Yes') {
            $cmd = "Remove-NetFirewallRule -DisplayName 'EmuRemote' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Easy2Link' -Direction Inbound -Program '$node' -Action Allow -Profile Any | Out-Null"
            try {
                Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd
            } catch {
                Show-Msg (T "沒有開放防火牆。之後第一次有裝置連進來時，Windows 會再詢問一次。" "The firewall wasn't opened. Windows will ask again the first time a device connects.") 'Warning'
            }
        }
    }

    # 7. 啟動（換檔案時若有人按捷徑開了，先關掉，確定跑的是新版）
    Get-Process Easy2Link -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Target\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
    if ($Quiet) { Start-Process $exe -ArgumentList '--silent' } else { Start-Process $exe }
    Exit-Lock   # 完成的視窗可能開很久，先讓出來
    Show-Msg (T "Easy2Link 安裝完成，已在背景執行。`n`n雙擊工作列右下角的 Easy2Link 圖示可以開啟控制台。`n第一台電腦請在控制台「建立群組」；其他電腦和手機按「加入群組」，用配對碼或 QR Code 綁定。" "Easy2Link is installed and running in the background.`n`nDouble-click the Easy2Link icon in the notification area to open the console.`nOn your first PC, press Create a group in the console. On other PCs and phones, press Join a group and pair with the pairing code or QR code.")
} catch {
    $msg = $_.Exception.Message
    # 舊版還在就把它開回來，不要讓這台電腦停在關掉的狀態
    if ($stopped -and (Test-Path -LiteralPath $exe)) {
        try { Start-Process $exe -ArgumentList '--silent'; Write-Log '已重新啟動原來的版本' } catch {}
    }
    if ($new) { Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue }
    Exit-Lock
    Show-Msg ((T "安裝失敗：" "Installation failed: ") + $msg + (T "`n`n紀錄檔：$LogFile" "`n`nLog file: $LogFile")) 'Error'
    exit 1
}
