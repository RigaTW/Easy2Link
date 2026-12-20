<p align="right"><a href="README.md"><img src="docs/images/lang-en-on.svg" alt="English" height="30"></a> <a href="README.zh-TW.md"><img src="docs/images/lang-zh.svg" alt="正體中文" height="30"></a></p>

# Easy2Link: control the Android emulators on your home PCs from anywhere

Watch and control the LDPlayer and MuMu emulators on any of your home PCs, from your phone or another computer.
Get a phone notification when an idle game disconnects, your character dies, or the screen freezes. Free, open source, and no server to set up.

**[⬇ Download the latest version](https://github.com/RigaTW/Easy2Link/releases/latest)**

![Console: every emulator and screen on the PCs in your group](docs/images/console.jpg)

![Phone app: devices, an alert, and settings](docs/images/phone.jpg)

<details>
<summary>More screenshots: watching an emulator, idle monitoring settings</summary>

![Watching an emulator, with the toolbar on the right](docs/images/viewer.jpg)

![Idle monitoring settings: notify the phone when the screen freezes, the game disconnects, or the character dies](docs/images/monitor.jpg)

</details>

<sub>Screenshots show version 0.9.55 and phone app 1.10.0. Computer names are examples, and the game and desktop pictures are placeholder artwork.</sub>

> **Language:** from version 0.9.56 and phone app 1.11.0, the console, phone app, installer and tray menu follow your system language: Traditional Chinese on a Chinese system, English everywhere else. The screenshots show the Chinese interface, so this guide gives the English label first, followed by the Chinese one, such as Watch (觀看).

## Features

- **Works away from home**: video goes directly between your phone and your PC (WebRTC), never through a relay server. Pairing messages travel through public Nostr relays and are encrypted. Most networks need neither Tailscale nor router port forwarding, though some mobile and company networks may block direct connections.
- **All your PCs in one list**: several PCs and dozens of emulators in one place, with remote start and restart.
  - Running emulators show a live preview on their card (360p, 30 fps, no sound). The console plays up to 6 at once. The phone app plays the top 4 at home; away from home it refreshes a still picture about every 20 seconds. Computer screens refresh every 15 seconds.
  - Each live preview uses roughly half a CPU core in that emulator.
  - Filter by All (全部), Emulators (模擬器) or Computer screens (電腦螢幕), and switch between standard and large previews.
- **Typing, including Chinese**: tap a text field in an emulator or on a PC and a typing bar appears in the phone app, the console and the web viewer. If it doesn't appear, use the typing button (打字).
- **Idle monitoring**: notifies your phone when a game crashes to the home screen, the picture freezes, the server connection drops, or words such as "dead" or "disconnected" appear on screen. Screenshots from just before the event are saved automatically.
- **Picture quality**: 720p by default; 1080p runs at 24 fps. Works even when the emulator window is minimized.
- **Computer screens**: watch and control a whole PC with mouse, keyboard and wheel. On a phone, one tap is a left click, and there are buttons for right click, typing and paste.
  - Capture, scaling, color conversion and encoding all run on the graphics card, so even 4K at original quality can reach 60 fps. PC sound is included and can be muted.
  - With several monitors, each one has its own card and preview, and you can switch while watching.
  - Screens can be shared with friends or by link. You are reminded first that the other person will see your entire screen.
- **Clipboard sync**: while watching a computer screen in the console, Ctrl+V sends your clipboard over before pasting, and text copied on that PC arrives in your clipboard. This works only within your own group; friends and share links never receive that PC's clipboard. The phone app has a paste button (貼上).
- **Single windows**: on a computer screen card, choose "⋯" → Watch a single window (觀看個別視窗…), or "⋮" in the phone app. Only that window's picture and that program's sound are sent, even when other windows cover it. A window can also be shared: the other person sees only that window, and keys that would leave it, such as the Windows key and Alt+Tab, are blocked.
- **Emulator sound**: available on Android 11 and later, such as LDPlayer 14 and MuMu 12. LDPlayer 9 runs Android 9 and has no sound.
- **Administrator mode**: Windows doesn't let normal programs control ones that run as administrator, such as LDPlayer, so the mouse and keyboard stop responding once you click them. Turn it on once from the computer screen card: "⋯" → Administrator mode (系統管理員模式…). Windows will ask for permission. The capture program is copied to Program Files, where normal programs can't change it, and accepts requests only from Easy2Link. You confirm again only when an update changes the capture program.
- **High quality, PC to PC**: press High quality (高畫質) next to another PC to view its whole screen through the open-source Sunshine and Moonlight, embedded in the console. It matches that screen's resolution and the refresh rate of both screens, up to 240 fps, with low latency. See [High quality](#high-quality-pc-to-pc).
- **Multiple windows**: choose "⋯" → Open in a new window (在新視窗開啟), or Ctrl+click Watch (觀看), to watch several screens side by side. Each one remembers its own quality, frame rate, window size and position.
- **Copy, paste and file transfer**: copy text between the screens you're watching and your own PC. Press Ctrl+C on a file in PC A's window and Ctrl+V in PC B's or an emulator's window to send it, or drag files and folders in from your own PC. PCs save to `Downloads\Easy2Link` and emulators to `Download`. Up to 5,000 files at a time, only within your own group and at normal quality.
- **USB bridge**: use a USB device plugged into another PC in your group (flash drive, card reader, license dongle, printer) as if it were plugged into yours. Off by default. See [USB bridge](#usb-bridge).
- **Private groups**: only paired phones and PCs can see your emulators, and every connection is encrypted.

## What Easy2Link does and doesn't do

- **It forwards your input.** Taps, swipes and keys from your phone or other PC go to the emulator unchanged, as if you were sitting at that PC.
- **It doesn't play for you.** There are no macros or auto-battle features. The only in-game action is the optional HP auto-return below, which taps one button you choose.
- **It doesn't touch the game.** It doesn't read or change game memory, inject code, or intercept or modify the game's network traffic.
- **Monitoring only reads the screen.** It takes periodic screenshots and uses the text recognition built into Windows to look for disconnects or deaths, and can read the level, experience and HP bar, then notifies you. It presses nothing unless you turn on HP auto-return.
- **A few automatic actions, which you control:**
  - Relaunch the game automatically (自動重開遊戲) is off by default. When on, it reopens the game app after it falls back to the home screen, or starts the emulator again if it was closed. It does nothing inside the game.
  - Return to village when HP is low (HP 低於…時自動按回村) is off by default. When on, it reads the HP bar every second and, when HP stays below the percentage you set, taps the return button you marked (again every 5 seconds if nothing happens, 3 taps at most). The game may treat this as a bot, so use it at your own risk.
  - To connect, Easy2Link turns on LDPlayer's local ADB connection setting. It makes a backup first, and you can disable this (see below).
- **Check your game's rules yourself.** Terms differ between games, and some forbid any third-party tool or remote control. You are responsible for any consequences of breaking a game's rules.

LDPlayer, MuMu and other names belong to their respective owners. This project is not affiliated with them.

## Download

From [Releases](https://github.com/RigaTW/Easy2Link/releases/latest):

| File | Use |
|---|---|
| `Easy2LinkSetup.exe` | Windows installer. Install it on every PC that runs emulators |
| `Easy2Link-arm64.apk` | Android app (an iPhone version is in preparation) |
| `Easy2Link-linux.tar.gz` | Linux version (Ubuntu and similar). Join a group and use a browser to view the emulators on other PCs |

Other files in a release are used by automatic updates and the high quality feature; you don't need to download them. If you build from source, the output goes to `windows/dist/`, `app/dist/` and `linux/dist/` (see [Building](#building)).

## Install on Windows (every PC)

1. Run `Easy2LinkSetup.exe`. The installer isn't digitally signed, so Windows may show "Windows protected your PC". Choose **More info** → **Run anyway**.
2. Answer **Yes** when asked about the firewall, so your phone and other PCs can connect.
3. Easy2Link then runs in the background and starts with Windows. Its icon is in the notification area at the bottom right.
4. Double-click the icon to open the console:
   - **First PC**: choose Create a group (建立群組) and give it a name, such as "Home".
   - **Other PCs**: on the first PC, press Pair a phone or new PC (綁定手機／新電腦) to show a 6-digit code. On the new PC, choose Join a group (加入群組) and enter it. PCs on the same local network are found automatically; if not, enter the first PC's IP address.
   - Only phones and PCs in the same group can see each other's emulators. Other people who install Easy2Link can't see yours.

The Getting started list (開始使用) at the top of the console walks you through creating a group, pairing a phone, checking access from outside, and confirming that an emulator is reachable. Close it once everything is ticked.

**LDPlayer's ADB setting is turned on for you.** Easy2Link sets each LDPlayer instance's ADB debugging to "Open local connection" and keeps a `.easy2link.bak` backup in the same folder. Stopped instances pick it up the next time they start. Running ones say they need a restart: press Restart (重新啟動), which is in the "⋮" menu in the phone app. To stop Easy2Link from changing this, add `"autoLdAdb": false` to `config.json`. MuMu needs no setup.

## Install on Linux (Ubuntu)

A Linux PC doesn't need to run emulators. Join a group, open the console in a browser, and you can watch and control the emulators on your Windows PCs.

```bash
tar -xzf Easy2Link-linux.tar.gz
bash easy2link/linux/install.sh
```

- It installs under your own account (`~/.local/share/easy2link`) and doesn't need sudo. The first time, it downloads Node.js from nodejs.org and checks its hash before using it.
- It runs in the background after you log in (a systemd user service). "Easy2Link" in the app menu opens the console at `http://localhost:8780/`. If port 8780 is unavailable, it switches to 18780 or 28780 and saves that in the config file.
- Press Join a group (加入群組) and enter the code shown by Pair a phone or new PC (綁定手機／新電腦) on a Windows PC.
- Logs: `journalctl --user -u easy2link -f`. Uninstall: `bash ~/.local/share/easy2link/linux/uninstall.sh`.

## Automatic updates

Since 0.9.10, each PC checks this project's [GitHub Releases](https://github.com/RigaTW/Easy2Link/releases) every 6 hours and installs new versions by itself. Versions 0.9.9 and earlier need one manual install.
Once one PC in a group has a new version, the others (Windows and Linux) update from it within about 10 minutes, and the phone app shows that a new version is available.

- **Turning it off**: switch off Automatic updates (自動更新) in Settings (設定). New versions are then only announced there, and install when you press Check for updates (檢查更新).
- Checking contacts only GitHub (api.github.com) and sends no group or emulator data. To disable it completely, add `"updateRepo": ""` to `config.json`.
- Updates are signed with the publisher's key, and PCs only pass official versions to each other.
- Updates wait until nobody is watching, because Easy2Link restarts for a few seconds. New files are prepared first and then swapped in; if that fails, the previous version is restored. The log is `%APPDATA%\Easy2Link\install.log`.
- Settings also lists the versions of the other PCs in your group. Press Check for updates (檢查更新) next to an older one to update it right away (that PC needs 0.9.16 or later).
- The phone downloads new app versions from your own PC, so it must be on your home Wi-Fi. The first time, Android asks you to allow installing unknown apps.
- If you build your own fork, it accepts only updates signed with your key. To update from your own project, set `"updateRepo": "your-account/project"` in `config.json`, or change `DEFAULT_UPDATE_REPO` in `agent/src/update.js`.

## Idle monitoring and notifications

Leave the emulator on the game screen, then choose Idle monitoring (掛機監控) from its "⋯" menu ("⋮" or a long press in the phone app). Easy2Link remembers which game is open and checks once a minute:

| Event | Details |
|---|---|
| Emulator closed | It crashed or was closed (closing it through Easy2Link doesn't count) |
| Emulator not responding | It is running but unreachable for more than 3 minutes |
| Game fell back to the home screen | The game crashed or returned to the Android home screen |
| Picture frozen | Nothing has changed for the time you set (10 minutes by default; can be turned off) |
| Game connection lost | The game is open but has had no connection to its server for more than 2 minutes. On by default. Games that don't use TCP cause no false alarms; they just can't be detected |
| Disconnect or death shown on screen | Windows text recognition finds words such as 重新連線 (reconnect), 連線中斷 (connection lost), 死亡 (dead) or 復活 (revive) in two of the last three checks, about 3 minutes. On by default, and you can change the keywords. Windows needs the Chinese (Traditional, Taiwan) language installed. Not available on Linux |

- **Phone notifications**: in the app's Settings tab (設定), turn on Receive idle alerts (接收掛機通知), then press Send a test notification (送出測試通知) to check. The app keeps a background connection, shown by a permanent notification. Set its battery use to "Unrestricted" so power saving doesn't cut it off.
- **Tap an alert** to see what happened and that emulator's current picture, with buttons to watch, launch the game, start, or restart the emulator.
- **Scheduled screenshots**: send the emulator's picture to your notification area every 15 minutes to 2 hours. They are silent, and only the latest one per emulator is kept.
- **Automatic evidence**: each alert saves screenshots from about the last 3 minutes (one per minute) and the text read from them, in the `samples` folder inside that PC's settings folder. Up to 40 sets are kept.
- **Save a sample** (存成範例畫面…): when a death or disconnect is on screen, choose this from the "⋯" or "⋮" menu. It saves the picture, shows the text it read, and tells you whether it would count as a death or disconnect, so you can adjust the keywords.
- **Relaunch automatically** (自動重開遊戲) is off by default. When on, it reopens a game that fell back to the home screen, and restarts an emulator that was closed before opening the game.
- The console keeps the full history under Idle alerts (掛機通知), and shows desktop notifications if your browser allows them. Clear history (清除紀錄), in the console or the phone app, clears it on every PC in the group.
- Launch game (啟動遊戲) in the emulator menu opens the game that monitoring remembered.

### Game stats: level, experience and HP (0.9.57 or later)

In the Idle monitoring settings, under Game stats (遊戲數值), each emulator has its own switches. The default positions are for Lineage M (天堂M). Use Calibrate positions (校準位置…) for other layouts:

- **Read the level and experience** (讀取等級和經驗值): once a minute, with Windows text recognition. The emulator's card in the console and in the phone app (1.12.0 or later) shows it as `Lv.87 · 56.90828% (+0.7164%/h)`. The hourly rate appears after 10 minutes at the same level.
- **Return to village when HP is low** (HP 低於…時自動按回村): reads the HP bar every second by its red length (no text recognition). When HP is below the percentage you set in two reads in a row, it taps the return button once and sends an alert. If the screen doesn't change and HP is still low 5 seconds later, it taps again, 3 times at most. It then waits until HP is well above the setting before it acts again, so it doesn't keep tapping in the village. Nothing happens while the bar is hidden (menus, loading, death).
- **Calibrate positions**: shows the emulator's current screen. Drag to box the HP bar, level and experience, tap where the return button is, then press Read again (重新讀取) to check the numbers. Test the return button (試按一次回村) taps it once so you can check it.
- Off by default. HP auto-return sends taps to the game, which the game may treat as a bot. Check the game's rules and use it at your own risk.

## Install the phone app (Android)

1. Copy `Easy2Link-arm64.apk` to your phone and install it. You need to allow installing unknown apps.
2. In the console, press Pair a phone or new PC (綁定手機／新電腦). In the app, press Scan QR code (掃描 QR Code) and scan it. Or press Use a pairing code (改用配對碼) and enter the PC's IP address and the 6-digit code. Each code works once, for 10 minutes.
3. The app has three tabs: Devices (裝置), Notifications (通知) and Settings (設定). Tap an available emulator or computer screen to open it full screen; the buttons at the top show one PC at a time. While watching, the button menu has back, home, recent apps, typing, sound and quality.
4. The "⋮" next to each emulator lets you start, restart or close it, and set up monitoring.
5. If you lose your phone, press Reset group key (重設群組密鑰) in the console's Settings. Every existing pairing stops working, the other PCs update automatically, and you scan again with your new phone.

## Picture quality

While watching, choose the quality from the button menu on the phone or the toolbar on the right in the console. The phone's default is in Settings → Default quality (預設畫質).

| Option | Resolution | Good for |
|---|---|---|
| Original | The emulator's own resolution, 24 fps | Screenshots and fine detail |
| 1080p | Long side 1920, 24 fps | A clear view of an idle game |
| 900p | Long side 1600, 30 fps | Sharp but still responsive |
| 720p (default, recommended) | Long side 1280 | Clear, light on data, low latency |
| 540p | Long side 960 | Very slow networks |

These limits apply to emulators: 720p and 540p can run at 60 fps, and the picture never exceeds the emulator's own resolution. Computer screens are encoded on the graphics card and can use 60 fps at any quality. The console remembers the setting for each screen.

**Why not 1080p at 30 fps?** The picture is compressed inside the emulator's Android, and LDPlayer only has a software encoder that runs on the CPU. A 1080p frame has 2.25 times the pixels of a 720p one; when the CPU can't keep up, frames queue and the delay grows. In our tests, 720p took about 30 ms and 900p about 40 ms, while 1080p at 30 fps swung between 60 and 600 ms. At 24 fps the CPU keeps up and the picture stays steady.

## High quality (PC to PC)

In the console, press High quality (高畫質) next to another PC to view and control its whole screen, close to sitting in front of it.

- **Built on open source**: Sunshine on the PC being viewed and Moonlight on the PC you're using. Moonlight is modified with an Easy2Link interface in Chinese (source in `viewer/`). Both are GPL-3.0. Fixed versions are downloaded from GitHub on first use and checked against their SHA-256, so they aren't in the installer.
- **No manual pairing**: the two PCs exchange pairing codes over your group's encrypted connection. Sunshine's web admin page is only reachable on that PC itself.
- **Quality**: uses that screen's resolution, scaled down if it doesn't fit yours, and the lower refresh rate of the two screens (30 to 240). The bitrate adjusts automatically.
- **Toolbar**: move the mouse to the top edge to switch mouse mode, show the cursor, go full screen, switch monitors, see stream information, or end. Shortcuts: Ctrl+Alt+Shift+Q ends, M switches mouse mode, S shows stream information, X toggles full screen.
- **Away from home**: if the PCs aren't on the same local network, install [Tailscale](https://tailscale.com/download/windows) (free for personal use) on both and sign in to the same account. Over Tailscale the limit is 60 fps.
- The first time it starts on a PC, Windows may ask about the firewall and administrator permission. Answer **Yes** on that PC.

## USB bridge

PCs in the same group can use each other's USB devices: flash drives, card readers, license dongles, printers and more. While connected, a device is unavailable on its original PC, as if you had moved it. Disconnect to give it back.

1. **Turn it on** in the console under Settings → USB bridge (USB 橋接). It is off by default. This installs the open-source [usbipd-win](https://github.com/dorssel/usbipd-win) for sharing; answer **Yes** once on that PC.
2. **Connect**: press USB next to another PC, then Connect (連接) beside a device.
3. **The first connection** installs the open-source [usbip-win2](https://github.com/vadimgrn/usbip-win2) on your PC (its driver is signed by Microsoft); answer **Yes** once. During installation, every USB 3.0 device on this PC, including keyboard and mouse, disconnects for a second or two.
4. Press Disconnect (中斷) to give a device back. Turning the bridge off takes back everything you shared and disconnects every remote device.

- **Security**: USB/IP has no password of its own, so the firewall blocks port 3240 from other PCs. USB data always goes through Easy2Link's authenticated group connection. System-level steps run in one fixed scheduled task that accepts only a few fixed commands.
- **Can't be shared**: keyboards, mice, Bluetooth adapters and USB hubs, so the PC always stays usable.
- **Automatic return**: if the PC using a device shuts down or crashes, the device goes back after 1 minute.
- **PCs with Oracle VirtualBox can't share devices**, because usbipd-win replaces VirtualBox's USB driver and its installation can hang while a virtual machine or emulator is using it. They can still connect to devices on other PCs.
- Windows PCs only. Speed depends on your network: a local network suits flash drives and dongles, while webcams and USB sound cards may not work.
- Uninstalling Easy2Link removes the bridge's scheduled task and firewall rules. Remove usbipd-win and usbip-win2 separately in Windows Settings → Apps.

## Keyboard control in the console

While watching an emulator (toggle with the ⌨ button on the right):

- **LDPlayer key mappings apply**: the mapping set for the current game on that PC is read automatically, including taps, swipes, the WASD joystick, and the right, middle and side mouse buttons. It changes with the game. Macro keys aren't supported.
- **Unmapped keys** go straight to the emulator: letters, Enter, arrows, F1 to F12 and so on. To type Chinese, use the typing button or tap a text field in the game, and compose with your own PC's input method.
- **Esc** is Android's Back button.
- The window adjusts to the emulator's shape, portrait or landscape, and returns to its previous size when you stop watching.
- The phone app doesn't support key mappings.

## Friends

For people you play with often: add each other once, then share and revoke with one click instead of sending links.

1. Both of you first create a group (建立群組) in the console. Each group has its own identity.
2. Open Friends (好友) → My friend code (我的好友碼) and send the code. Your friend pastes it under Friends in their console, or scans the QR code with the phone app (the phone must already be paired with their own PC, which sends the invitation).
3. A count appears next to Friends. Open it and press Accept (接受). If you both enter each other's code, you become friends right away.
4. Press Share (分享) on an emulator, then choose the friend, view only or control, and how long it lasts. Your friend sees only what you shared and can't start or stop emulators.
5. Manage shares (分享管理) lists shares from every PC in your group. Revoking one cuts off your friend's picture immediately. Deleting a friend removes you on their side too.
6. You can also share emulators and screens on other PCs in your group from this console (those PCs need 0.9.11 or later).

How it works: your friend's PC sends an encrypted connection request through public Nostr relays. The key comes from both groups' identities (ECDH), so relays can't read it, and video still goes directly from your PC to your friend. When your friend uses a phone, their own PC exchanges the connection details for it. Invitations to someone offline are sent again every 10 minutes.

## Share by link (one-time)

1. Press Share (分享) on an emulator, then choose view only or control and a time limit to get a QR code and a link.
2. Your friend scans the QR code with the Easy2Link app from anywhere (a screenshot of it works). On the same Wi-Fi, a browser can open the local address. They see **only what you shared** and can't start or stop emulators.
3. **No app needed** (internet café, someone else's PC): press Copy web link (複製網頁網址) to get a `https://rigatw.github.io/Easy2Link/v/#k=…&p=…` address that opens in any browser, from anywhere (since 0.9.37).
   - Video still goes directly from your PC to that browser, with no relay server.
   - The share code is in the part after `#`, which is never sent to any website. On a public computer, close the tab when you're done.
   - Anyone with the link can connect. Give control only to people you trust, and revoke it afterwards.
   - When sharing a computer screen, clicks don't reach programs running as administrator, such as LDPlayer, while they are in front. Turn on Administrator mode on that PC first.
4. Revoke a link anytime in Manage shares (分享管理); the picture stops immediately.

## Using it away from home (no Tailscale, no server)

Pair your phone once on your home Wi-Fi. After that, just open the app wherever you are:

1. The app tries your home network address first. If that fails, it sends an encrypted request to your PC through **public Nostr relays**. Relays pass on only a few KB of encrypted connection details, can't read them, and never carry video.
2. Both sides find their public addresses with STUN, then **video and touch go directly between them** (WebRTC), preferring IPv6.
3. No relay server is ever used. If a network doesn't allow a direct connection, the app says so instead of quietly using someone else's server.

To improve your chances of a direct connection:

- In the console, open Settings → Outside connection check (外面連線檢查) to see whether this PC is reachable from outside, with suggestions.
- Turn on **IPv6** on your home router. With IPv6 on your mobile network too, a direct connection almost always works.
- Turn on **UPnP** on your home router. Easy2Link then opens UDP ports 47810–47829 so IPv4 connects reliably too.
- When you start watching, the actual path appears briefly at the top left, for example IPv6 direct (IPv6 直連).

If your group has several PCs, any one that is on is enough to find the whole group. Tailscale still works (the QR code includes its address) but isn't required.

## Architecture

```
Phone app / console in a browser
      │  At home: direct WebSocket
      │  Away: encrypted messages through public Nostr relays (connection details only)
      ▼
Easy2Link on the entry PC ──found automatically on the LAN──► Easy2Link on other PCs
      │                                                          │
      │ adb + scrcpy server                                      │
      ▼                                                          ▼
 LDPlayer / MuMu                                            LDPlayer / MuMu
      │                                                          │
      └── WebRTC (H.264 video, touch), directly from the PC running the emulator ──┘
          (IPv6 first; IPv4 via STUN hole punching or UPnP; no relay server)

Friends: their Easy2Link ──encrypted over Nostr (friend key)──► your Easy2Link
         video still goes directly from your PC to their browser or phone
```

## Source code

| Folder | Contents |
|---|---|
| `agent/` | The service on each PC (Node.js): finds emulators, captures video, WebRTC, forwarding between PCs, Nostr signaling (`src/nostr.js`), UPnP and connection checks (`src/network.js`) |
| `agent/public/` | Console web page |
| `windows/` | Tray program (C#), installer script, build scripts |
| `app/` | Phone app (Flutter, one code base for Android and iPhone) |
| `viewer/` | Viewer for High quality (a patch for Moonlight and its build script) |
| `linux/` | Linux install and uninstall scripts |
| `docs/v/` | Web page that opens share links in a browser (GitHub Pages) |

### Building

You need Node.js (run `npm install` in `agent/`) and Flutter. The first build downloads adb (Android SDK Platform-Tools) from Google.

Use a new version number for every build you give to other PCs: PCs in a group update only from a newer version, so a rebuild with the same number won't spread. `build.ps1` stops with a reminder if that version was already built.

```powershell
powershell -ExecutionPolicy Bypass -File windows\set-version.ps1 -Next
```

```powershell
powershell -ExecutionPolicy Bypass -File windows\build.ps1
```

```powershell
powershell -ExecutionPolicy Bypass -File app\build-apk.ps1
```

`build-apk.ps1` produces a universal `app\dist\Easy2Link.apk`. To include the phone app in the Windows installer and automatic updates, first build with `flutter build apk --release --split-per-abi --target-platform android-arm64`, save `app-arm64-v8a-release.apk` as `app\dist\Easy2Link-arm64.apk`, then run `windows\build.ps1`.

**Signing keys (not in this repository; back up your own)**

- `windows/release-key.pem`: private key that signs the update list. PCs install only versions signed with it; the public key is in `agent/src/release-key.js`. When you build from source without this file, **a new pair is generated** and the public key is written to `agent/src/release-key.js`. Your build then accepts only your own updates and is separate from the official one.
- `app/android/emuremote-release.jks` and `app/android/key.properties`: signing key for the app. Without them, Flutter's debug key is used; the app installs but can't replace the official one. If you lose your key, people must uninstall the old app before installing a new version.

## Upgrading from EmuRemote

Easy2Link used to be called EmuRemote. Just run the new `Easy2LinkSetup.exe`:

- The old program, shortcuts and startup entry are removed. Groups, friends and shares carry over, with no need to pair again.
- The program's location changed, so allow it through Windows Firewall once more: answer **Yes** during installation, or press Open the firewall (開放防火牆) in the Getting started list.
- Old QR codes, share links and friend codes (starting with `emuremote://`) still work.
- On Android, install the new `Easy2Link-arm64.apk` over the old app. Pairing is kept.

## Settings and logs

- Settings: `%APPDATA%\Easy2Link\config.json`
- Log: `%APPDATA%\Easy2Link\agent.log`, or View log (查看記錄檔) in the tray icon's menu
- Uninstall: Windows Settings → Apps → Easy2Link

## License

Easy2Link is licensed under [GPL-3.0](LICENSE): you may use, change and distribute it freely. If you distribute a modified version, you must also publish its source code under GPL-3.0.
Third-party components are listed in [THIRD-PARTY.md](THIRD-PARTY.md).
