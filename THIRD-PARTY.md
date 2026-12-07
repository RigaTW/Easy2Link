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

其餘間接相依套件的授權，見 `agent/node_modules` 裡各自的 LICENSE 檔。

## 手機 App（Flutter）

| 元件 | 用途 | 授權 |
|---|---|---|
| [Flutter](https://flutter.dev) | App 框架 | BSD-3-Clause |
| [flutter_webrtc](https://github.com/flutter-webrtc/flutter-webrtc) | WebRTC | MIT |
| [mobile_scanner](https://github.com/juliansteenbakker/mobile_scanner) | 掃描 QR code（Android 版使用 Google ML Kit） | BSD-3-Clause |
| [crypto](https://pub.dev/packages/crypto) | 雜湊 | BSD-3-Clause |


## 商標

LDPlayer（雷電模擬器）、MuMu 模擬器等名稱屬於各自的權利人，本專案只用來說明相容性，與他們沒有關係。
