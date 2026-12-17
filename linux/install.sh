#!/usr/bin/env bash
# Easy2Link Linux 版安裝（Ubuntu 等）：裝在目前使用者底下，不需要 sudo。
#   用法：tar -xzf Easy2Link-linux.tar.gz && bash easy2link/linux/install.sh
# 會建立：
#   ~/.local/share/easy2link            程式
#   ~/.config/Easy2Link                 設定（群組、好友等；移除程式也會保留）
#   ~/.config/systemd/user/easy2link.service   登入後自動在背景執行
#   應用程式選單裡的「Easy2Link」        打開控制台（瀏覽器）
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${XDG_DATA_HOME:-$HOME/.local/share}/easy2link"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
NODE_VER="v24.18.0"
UPDATE=0
BUNDLE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --update) UPDATE=1 ;;
    --bundle) BUNDLE="$2"; shift ;;
  esac
  shift
done

say() { echo "[Easy2Link] $*"; }
# 跟隨系統語言：中文顯示中文，其他語言顯示英文
t() { case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in zh*) printf '%s' "$1" ;; *) printf '%s' "$2" ;; esac; }

case "$(uname -m)" in
  x86_64|amd64) ARCH=x64; NODE_SHA=55aa7153f9d88f28d765fcdad5ae6945b5c0f98a36881703817e4c450fa76742 ;;
  aarch64|arm64) ARCH=arm64; NODE_SHA=58c9520501f6ae2b52d5b210444e24b9d0c029a58c5011b797bc1fe7105886f6 ;;
  *) say "$(t "不支援這種 CPU：" "Unsupported CPU: ")$(uname -m)"; exit 1 ;;
esac

# 1. 停掉舊版
systemctl --user stop easy2link.service 2>/dev/null || true

# 2. 複製程式
mkdir -p "$TARGET"
rm -rf "$TARGET/agent" "$TARGET/linux"
cp -r "$SRC/agent" "$SRC/linux" "$TARGET/"

# 3. Node.js 執行環境（官方版本，下載後比對雜湊；版本相同就沿用）
NODE="$TARGET/runtime/node"
if [ ! -x "$NODE" ] || [ "$("$NODE" -v 2>/dev/null)" != "$NODE_VER" ]; then
  say "$(t "下載 Node.js $NODE_VER（$ARCH）…" "Downloading Node.js $NODE_VER ($ARCH)…")"
  TMP="$(mktemp -d)"
  URL="https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$ARCH.tar.xz"
  if command -v curl >/dev/null; then curl -fsSL "$URL" -o "$TMP/node.tar.xz"; else wget -q "$URL" -O "$TMP/node.tar.xz"; fi
  echo "$NODE_SHA  $TMP/node.tar.xz" | sha256sum -c --quiet - || { say "$(t "Node.js 檔案驗證失敗" "Node.js file check failed")"; exit 1; }
  tar -xJf "$TMP/node.tar.xz" -C "$TMP"
  mkdir -p "$TARGET/runtime"
  cp "$TMP/node-$NODE_VER-linux-$ARCH/bin/node" "$NODE.new"
  chmod +x "$NODE.new"
  mv -f "$NODE.new" "$NODE"
  rm -rf "$TMP"
fi

# 4. 更新檔（自動更新時，把整包留下來，之後可以再傳給其他電腦和手機）
if [ -n "$BUNDLE" ] && [ -f "$BUNDLE/manifest.json" ]; then
  rm -rf "$TARGET/update"
  mkdir -p "$TARGET/update"
  find "$BUNDLE" -maxdepth 1 -type f ! -name '*.part' -exec cp {} "$TARGET/update/" \;
fi

# 5. 登入後自動在背景執行
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/easy2link.service" <<EOF
[Unit]
Description=Easy2Link emulator remote
After=network-online.target

[Service]
ExecStart="$NODE" "$TARGET/agent/src/server.js"
WorkingDirectory=$TARGET
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable easy2link.service >/dev/null 2>&1 || true
systemctl --user restart easy2link.service

# 6. 應用程式選單：打開控制台
mkdir -p "$APPS_DIR"
cat > "$APPS_DIR/easy2link.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Easy2Link
Comment=Emulator remote console
Comment[zh_TW]=模擬器遠端控制台
Exec=bash "$TARGET/linux/open.sh"
StartupWMClass=Easy2Link
Icon=$TARGET/linux/icon.png
Terminal=false
Categories=Network;RemoteAccess;
EOF
update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true

VERSION="$(sed -n "s/^export const VERSION = '\(.*\)';/\1/p" "$TARGET/agent/src/server.js")"
if [ "$UPDATE" = 1 ]; then
  say "$(t "已更新到 $VERSION" "Updated to $VERSION")"
  exit 0
fi

# 等服務起來再打開控制台
for _ in $(seq 1 20); do
  if curl -fs http://127.0.0.1:8780/health >/dev/null 2>&1 || wget -qO- http://127.0.0.1:8780/health >/dev/null 2>&1; then break; fi
  sleep 0.5
done
say "$(t "Easy2Link $VERSION 安裝完成，已在背景執行（登入後會自動啟動）。" "Easy2Link $VERSION is installed and running in the background (it starts when you log in).")"
say "$(t "控制台：http://localhost:8780/  （應用程式選單裡也有「Easy2Link」）" "Console: http://localhost:8780/  (also Easy2Link in the applications menu)")"
say "$(t "在控制台按「加入群組」，輸入其他電腦顯示的 6 位數配對碼。" "In the console, press Join a group and enter the 6-digit pairing code shown on another computer.")"
say "$(t "記錄檔：" "Log: ")journalctl --user -u easy2link -f"
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
  say "$(t "偵測到 ufw 防火牆。要讓其他電腦找到這台，請執行：" "ufw firewall detected. To let other computers find this one, run:")"
  say "  sudo ufw allow 8780/tcp && sudo ufw allow 8781/udp && sudo ufw allow 47810:47829/udp"
fi
if ! command -v google-chrome >/dev/null && ! command -v chromium >/dev/null && ! command -v chromium-browser >/dev/null && [ ! -x /snap/bin/chromium ]; then
  say "$(t "建議安裝 Chrome 或 Chromium（例如：sudo snap install chromium），控制台會開成獨立視窗，觀看畫面也最穩定。" "Installing Chrome or Chromium is recommended (for example: sudo snap install chromium): the console opens in its own window and watching is most stable.")"
fi
(setsid bash "$TARGET/linux/open.sh" >/dev/null 2>&1 &) || true
