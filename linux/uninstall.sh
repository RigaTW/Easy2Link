#!/usr/bin/env bash
# 移除 Easy2Link（設定檔 ~/.config/Easy2Link 會保留）
set -u
TARGET="${XDG_DATA_HOME:-$HOME/.local/share}/easy2link"
systemctl --user disable --now easy2link.service 2>/dev/null || true
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/easy2link.service"
systemctl --user daemon-reload 2>/dev/null || true
rm -f "${XDG_DATA_HOME:-$HOME/.local/share}/applications/easy2link.desktop"
rm -rf "$TARGET"
case "${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}" in
  zh*) echo "[Easy2Link] 已移除。設定檔保留在 ${XDG_CONFIG_HOME:-$HOME/.config}/Easy2Link，不需要可以手動刪除。" ;;
  *) echo "[Easy2Link] Removed. Settings are kept in ${XDG_CONFIG_HOME:-$HOME/.config}/Easy2Link; delete that folder if you don't need them." ;;
esac
