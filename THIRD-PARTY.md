# 第三方元件

Easy2Link 本身以 [GPL-3.0](LICENSE) 授權。以下是它用到的第三方元件與各自的授權。

## 電腦端（Windows／Linux）

| 元件 | 用途 | 授權 | 怎麼取得 |
|---|---|---|---|
| [scrcpy server](https://github.com/Genymobile/scrcpy) v5.0.1 | 在模擬器裡擷取畫面、送出觸控 | Apache-2.0（[全文](licenses/Apache-2.0.txt)） | 隨原始碼附在 `agent/vendor/scrcpy-server`，未修改 |
| Android Debug Bridge（adb） | 連線到模擬器 | Apache-2.0，Android Open Source Project | `windows/build.ps1` 第一次打包時從 Google 官方下載 Android SDK Platform-Tools，授權見下載內容的 `NOTICE.txt` |
| [Node.js](https://nodejs.org) | 執行環境 | MIT | 打包時複製打包電腦上的 `node.exe` |
| [werift](https://github.com/shinyoshiaki/werift-webrtc) | WebRTC | MIT | npm |
| [ws](https://github.com/websockets/ws) | WebSocket | MIT | npm |
| [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | 配對 QR code | MIT | npm |
| [Microsoft WebView2 SDK](https://www.nuget.org/packages/Microsoft.Web.WebView2) 1.0.4370.26 | 控制台視窗（用 Windows 內建的 WebView2 執行環境顯示） | BSD-3-Clause（安裝後見 `WebView2-LICENSE.txt`） | `windows/build.ps1` 打包時從 NuGet 下載固定版本 |

其餘間接相依套件的授權，見 `agent/node_modules` 裡各自的 LICENSE 檔。

「區網高畫質」第一次使用時才下載（比對固定的 SHA-256），不放進安裝檔：

| 元件 | 用途 | 授權 | 怎麼取得 |
|---|---|---|---|
| [Sunshine](https://github.com/LizardByte/Sunshine) v2026.914 lite | 被看的電腦：擷取並編碼整個螢幕 | GPL-3.0 | 從 Sunshine 官方 GitHub Releases 下載，未修改 |
| Easy2Link 高畫質觀看程式（以 [Moonlight](https://github.com/moonlight-stream/moonlight-qt) v6.2.0 修改） | 看的電腦：解碼、顯示、送出滑鼠鍵盤 | GPL-3.0 | 修改內容與建置腳本在 [`viewer/`](viewer)，建好的檔案放在本專案的 GitHub Releases；內含 Qt、FFmpeg、SDL 等元件，授權見 Moonlight 原始碼 |
| [usbipd-win](https://github.com/dorssel/usbipd-win) v5.3.0 | USB 橋接：分享這台的 USB 裝置（開啟「USB 橋接」時安裝） | GPL-3.0 | 從官方 GitHub Releases 下載安裝檔，未修改 |
| [usbip-win2](https://github.com/vadimgrn/usbip-win2) v0.9.8.1 | USB 橋接：使用其他電腦的 USB 裝置（第一次連接時安裝） | GPL-3.0 | 從官方 GitHub Releases 下載安裝檔，未修改 |


## 手機 App（Flutter）

| 元件 | 用途 | 授權 |
|---|---|---|
| [Flutter](https://flutter.dev) | App 框架 | BSD-3-Clause |
| [flutter_webrtc](https://github.com/flutter-webrtc/flutter-webrtc) | WebRTC | MIT |
| [mobile_scanner](https://github.com/juliansteenbakker/mobile_scanner) | 掃描 QR code（Android 版使用 Google ML Kit） | BSD-3-Clause |
| [Google Sans](https://github.com/googlefonts/googlesans) | 英文、數字字型（只留拉丁字母） | OFL-1.1 |
| [Noto Sans TC](https://fonts.google.com/noto/specimen/Noto+Sans+TC) | 中文字型 | OFL-1.1 |
| [crypto](https://pub.dev/packages/crypto) | 雜湊 | BSD-3-Clause |


## 商標

LDPlayer（雷電模擬器）、MuMu 模擬器、Tailscale 等名稱屬於各自的權利人，本專案只用來說明相容性，與他們沒有關係。Easy2Link 不內含、不安裝 Tailscale，只讀取使用者自己安裝的 Tailscale 狀態。
