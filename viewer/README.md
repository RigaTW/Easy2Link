# Easy2Link 高畫質觀看程式

「區網高畫質」看的那台電腦用的程式。以 [Moonlight](https://github.com/moonlight-stream/moonlight-qt) v6.2.0（GPL-3.0）修改，被看的電腦跑 [Sunshine](https://github.com/LizardByte/Sunshine)。

## 和原版 Moonlight 不一樣的地方

- 只由 Easy2Link 控制台開啟（直接執行會提示從控制台開），沒有主機清單、設定頁
- 串流視窗標題、圖示是 Easy2Link 的
- 串流畫面上方有 Easy2Link 的浮動工具列（滑鼠移到畫面最上面出現）：遠端桌面／遊戲滑鼠、顯示游標、全螢幕、切換螢幕（那台有好幾個螢幕時）、畫質資訊、縮小、結束
- 遠端桌面滑鼠模式預設顯示這台的游標
- 不連到外部伺服器：不檢查更新、不下載手把對應與相容清單、不用 Discord 狀態、不在區網掃描主機（mDNS）

修改全部在 `easy2link.patch`（對 moonlight-qt `v6.2.0`），新增的檔案是 `app/streaming/e2ltoolbar.*`。

## 建置

需要：

- Visual Studio 2026 Build Tools，勾選「使用 C++ 的桌面開發」
- Qt 6.12.0 MSVC 64 位元，例如用 aqtinstall（要用 Moonlight 官方 CI 指定的版本才找得到 6.12）：
  ```powershell
  python -m venv D:\e2l-build\venv
  D:\e2l-build\venv\Scripts\pip install "git+https://github.com/miurahr/aqtinstall.git@073e34d7c2ab4ae6961ed7cca690b3abd5ba5a7e"
  D:\e2l-build\venv\Scripts\aqt install-qt windows desktop 6.12.0 win64_msvc2022_64 -O D:\e2l-build\Qt
  ```

然後：

```powershell
powershell -ExecutionPolicy Bypass -File viewer\build.ps1 -Work D:\e2l-build -Qt D:\e2l-build\Qt\6.12.0\msvc2022_64
```

腳本會下載 moonlight-qt 原始碼與它的預先編譯相依元件、套用 patch、編譯，輸出 `windows\dist\viewer\e2l-viewer-<版本>.zip` 和它的 SHA-256。
把 zip 上傳到 Easy2Link 的 GitHub Releases，並更新 `agent/src/hq.js` 裡 `TOOLS.viewer` 的網址和 SHA-256。

## 修改 patch

在 `<Work>\moonlight-qt` 改好之後：

```bash
# 用 Git Bash 執行（PowerShell 的 > 會存成 UTF-16）
cd /d/e2l-build/moonlight-qt
git add -N app/streaming/e2ltoolbar.cpp app/streaming/e2ltoolbar.h app/gui/E2LLoading.qml
git -c core.autocrlf=false diff HEAD -- . ':(exclude)app/easy2link.ico' ':(exclude)app/res/e2l-icon.png' > <Easy2Link>/viewer/easy2link.patch
```

圖示（`app/easy2link.ico`、`app/res/e2l-icon.png`）不放在 patch 裡，由 `build.ps1` 從 Easy2Link 複製。

並把 `build.ps1` 的 `$Version` 加一。
