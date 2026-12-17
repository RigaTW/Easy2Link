#!/usr/bin/env bash
# 打開 Easy2Link 控制台：有 Chrome／Chromium／Edge／Brave 就開成獨立視窗（沒有網址列，像一般程式），
# 沒有的話用預設瀏覽器開分頁。Chrome 系列內建 H.264，觀看畫面最穩定。
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/Easy2Link/config.json"
PORT="$(sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9]\{1,5\}\).*/\1/p' "$CONF" 2>/dev/null | head -n 1)"
URL="http://localhost:${PORT:-8780}/"
for b in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge microsoft-edge-stable brave-browser; do
  if command -v "$b" >/dev/null 2>&1; then
    exec "$b" --app="$URL" --window-size=1100,760 --class=Easy2Link >/dev/null 2>&1
  fi
done
if [ -x /snap/bin/chromium ]; then
  exec /snap/bin/chromium --app="$URL" --window-size=1100,760 --class=Easy2Link >/dev/null 2>&1
fi
exec xdg-open "$URL" >/dev/null 2>&1
