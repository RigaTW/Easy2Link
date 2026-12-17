# Easy2Link 移除程式
Add-Type -AssemblyName System.Windows.Forms
# 跟隨 Windows 顯示語言：中文顯示中文，其他語言顯示英文
$Zh = (Get-UICulture).TwoLetterISOLanguageName -eq 'zh'
function T($zh, $en) { if ($Zh) { $zh } else { $en } }
$Target = Join-Path $env:LOCALAPPDATA 'Programs\Easy2Link'

$ans = [System.Windows.Forms.MessageBox]::Show((T '確定要移除 Easy2Link 嗎？' 'Remove Easy2Link?'), 'Easy2Link', 'YesNo', 'Question')
if ($ans -ne 'Yes') { exit 0 }

Get-Process Easy2Link -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Target\*" } | Stop-Process -Force
Get-Process adb -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$Target\*" } | Stop-Process -Force
Start-Sleep -Milliseconds 800

Remove-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'Easy2Link' -ErrorAction SilentlyContinue
# 系統管理員模式的排程工作（刪除需要系統管理員權限：有開過才會詢問）
schtasks.exe /query /tn 'Easy2Link\Screen' 2>$null | Out-Null
$hasTask = $LASTEXITCODE -eq 0
schtasks.exe /query /tn 'Easy2Link\HQ' 2>$null | Out-Null
if ($LASTEXITCODE -eq 0) { $hasTask = $true }
$protected = Join-Path $env:ProgramFiles 'Easy2Link'
$protectedHq = Join-Path $env:ProgramFiles 'Easy2Link HQ'
$protectedUsb = Join-Path $env:ProgramFiles 'Easy2Link USB'
$usbX = Join-Path $env:ProgramData 'Easy2Link\usb'
if ($hasTask -or (Test-Path -LiteralPath $protected) -or (Test-Path -LiteralPath $protectedHq) -or (Test-Path -LiteralPath $protectedUsb)) {
    # 也刪掉高畫質（Sunshine、Ctrl+Alt+Del）和 USB 橋接的排程工作、程式資料夾、防火牆規則
    # （usbipd-win、usbip-win2 是另外安裝的開源程式，留給使用者在「已安裝的應用程式」自己移除）
    $cmd = "foreach (`$t in 'Easy2Link\Screen', 'Easy2Link\HQ', 'Easy2Link\HQ-SAS', 'Easy2Link\USB') { schtasks.exe /end /tn `$t 2>`$null | Out-Null; schtasks.exe /delete /tn `$t /f 2>`$null | Out-Null }; Start-Sleep -Milliseconds 500; Remove-Item -LiteralPath '$protected', '$protectedHq', '$protectedUsb', '$usbX' -Recurse -Force -ErrorAction SilentlyContinue; Get-NetFirewallRule -DisplayName 'Easy2Link HQ*', 'Easy2Link USB*' -ErrorAction SilentlyContinue | Remove-NetFirewallRule"
    try { Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cmd } catch {}
}
Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Easy2Link' -Recurse -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Easy2Link.lnk') -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Easy2Link.lnk') -ErrorAction SilentlyContinue

try {
    if (Get-NetFirewallRule -DisplayName 'Easy2Link' -ErrorAction SilentlyContinue) {
        Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', "Remove-NetFirewallRule -DisplayName 'Easy2Link'"
    }
} catch {}

# 這支腳本本身在安裝資料夾裡，改由暫存的命令稍後刪除整個資料夾
$cleanup = "Start-Sleep 2; Remove-Item -LiteralPath '$Target' -Recurse -Force"
Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', $cleanup

[System.Windows.Forms.MessageBox]::Show((T "Easy2Link 已移除。`n設定檔保留在 $env:APPDATA\Easy2Link，不需要可以手動刪除。" "Easy2Link was removed.`nSettings are kept in $env:APPDATA\Easy2Link; delete that folder if you don't need them."), 'Easy2Link') | Out-Null
