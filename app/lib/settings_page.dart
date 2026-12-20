import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'agent_client.dart';
import 'l10n.dart';
import 'native.dart';
import 'prefs.dart';
import 'store.dart';
import 'theme.dart';
import 'viewer_page.dart' show qualityLabels, quality60;

const _repo = 'https://github.com/RigaTW/Easy2Link';

/// 設定：綁定的群組、通知、觀看畫質、外觀、版本與更新。
class SettingsPage extends StatefulWidget {
  const SettingsPage({
    super.key,
    required this.active,
    required this.hostCount,
    required this.update,
    required this.updateProgress,
    required this.onScan,
    required this.onPairCode,
    required this.onUnbind,
    required this.onUpdateFound,
    required this.onInstall,
  });

  /// 目前正顯示這一頁（切過來時重新讀取通知權限等狀態）
  final bool active;
  final int hostCount;
  final AppUpdate? update;
  final double? updateProgress;
  final VoidCallback onScan, onPairCode, onUnbind, onInstall;

  /// 檢查到的新版：電腦上的、GitHub 上的
  final void Function(AppUpdate? pc, AppUpdate? github) onUpdateFound;

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> with WidgetsBindingObserver {
  AlertsState? _alerts;
  ({int code, String name})? _version;
  String _hostVersion = '';
  String _hostName = '';
  bool _checking = false;
  String? _checkResult;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Native.appVersion().then((v) {
      if (mounted) setState(() => _version = v);
    });
    _refresh();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didUpdateWidget(SettingsPage old) {
    super.didUpdateWidget(old);
    if (widget.active && !old.active) _refresh();
  }

  // 從系統設定（通知權限、省電）回來時更新狀態
  @override
  void didChangeAppLifecycleState(AppLifecycleState s) {
    if (s == AppLifecycleState.resumed) _refresh();
  }

  Future<void> _refresh() async {
    final s = await Native.alertsState();
    if (mounted) setState(() => _alerts = s);
  }

  void _snack(String t) => ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(t)));

  Future<void> _toggleAlerts(bool on) async {
    if (on) {
      if (store.member == null) return _snack(tr('要先綁定自己的電腦', 'Pair your own computer first'));
      final s = await Native.alertsState();
      if (!s.notifAllowed) await Native.askNotifPermission();
      await Native.alertsStart();
    } else {
      await Native.alertsStop();
    }
    await Future.delayed(const Duration(milliseconds: 400));
    _refresh();
  }

  Future<void> _test() async {
    final c = AgentClient(store.member!);
    try {
      await c.connect();
      await c.alertTest();
      _snack(tr('已送出，幾秒內會跳出通知。點一下通知看看能不能打開', 'Sent. A notification should appear in a few seconds. Tap it to check that it opens'));
    } catch (e) {
      _snack(tr('送不出去：$e', "Couldn't send: $e"));
    } finally {
      c.close();
    }
  }

  Future<void> _checkUpdate() async {
    if (_checking) return;
    setState(() {
      _checking = true;
      _checkResult = null;
    });
    // 電腦和 GitHub 同時檢查，其中一個連得到就有結果
    AppUpdate? pc, gh;
    var ok = false;
    Object? err;
    await Future.wait([
      if (store.member != null)
        _checkPc().then((u) {
          pc = u;
          ok = true;
        }).catchError((e) {
          err ??= e;
        }),
      AppUpdate.fromGitHub().then((u) {
        gh = u;
        ok = true;
      }).catchError((e) {
        err = e;
      }),
    ]);
    if (!mounted) return;
    if (ok) widget.onUpdateFound(pc, gh);
    setState(() {
      _checking = false;
      _checkResult = !ok
          ? tr('連不到 GitHub，沒辦法檢查：$err', "Can't reach GitHub, so couldn't check: $err")
          : pc == null && gh == null
              ? tr('已經是最新版', 'Already up to date')
              : null;
    });
  }

  Future<AppUpdate?> _checkPc() async {
    final c = AgentClient(store.member!);
    try {
      await c.connect();
      _hostVersion = '${c.hello['version'] ?? ''}';
      _hostName = '${c.hello['name'] ?? ''}';
      return await AppUpdate.fromHello(c);
    } finally {
      c.close();
    }
  }

  /// 單選清單：從下面滑出來，目前的選項打勾
  Future<T?> _pick<T>(String title, List<(T, String, String?)> items, T current) => showModalBottomSheet<T>(
        context: context,
        isScrollControlled: true,
        builder: (c) => SafeArea(
          child: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              ListTile(title: Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700))),
              for (final (v, label, note) in items)
                ListTile(
                  title: Text(label),
                  subtitle: note == null ? null : Text(note),
                  selected: v == current,
                  trailing: v == current ? Icon(Icons.check, color: Palette.of(c).accent) : null,
                  onTap: () => Navigator.pop(c, v),
                ),
              const SizedBox(height: 8),
            ]),
          ),
        ),
      );

  static Map<String, String> get _themes => {'system': tr('跟隨手機', 'Same as phone'), 'light': tr('白天', 'Light'), 'dark': tr('黑夜', 'Dark')};

  Future<void> _pickTheme() async {
    final t = await _pick(tr('外觀', 'Appearance'), [for (final e in _themes.entries) (e.key, e.value, null)], store.theme.value);
    if (t != null) await store.saveTheme(t);
    if (mounted) setState(() {});
  }

  static Map<String, String> get _langs => {'system': tr('跟隨手機', 'Same as phone'), 'zh': '中文', 'en': 'English'};

  Future<void> _pickLang() async {
    final l = await _pick(tr('語言（Language）', 'Language（語言）'), [for (final e in _langs.entries) (e.key, e.value, null)], store.lang.value);
    if (l == null || l == store.lang.value) return;
    setState(() => _checkResult = null); // 上一次檢查更新的結果是舊語言的文字
    await store.saveLang(l);
    rebuildAll();
    if (!Platform.isIOS) await Native.alertsRestart(); // 背景通知也換成新的語言
  }

  Future<void> _pickQuality() async {
    final q = await _pick(
      tr('預設畫質', 'Default quality'),
      [
        for (final e in qualityLabels.entries)
          (
            e.key,
            e.value,
            e.key == '720'
                ? tr('建議：清楚又省流量', 'Recommended: clear and light on data')
                : quality60.contains(e.key)
                    ? null
                    : tr('模擬器每秒最多 ${e.key == '900' ? 30 : 24} 格', 'Emulators up to ${e.key == '900' ? 30 : 24} fps'),
          ),
      ],
      store.quality,
    );
    if (q == null) return;
    await store.saveQuality(q, store.fps);
    if (mounted) setState(() {});
  }

  Future<void> _pickFps() async {
    final f = await _pick(tr('每秒格數', 'Frame rate'), [(30, '30', tr('比較省電、省流量', 'Saves battery and data')), (60, '60', tr('動作比較順；模擬器要選 720p 或 540p', 'Smoother motion; for emulators choose 720p or 540p'))], store.fps);
    if (f == null) return;
    await store.saveQuality(store.quality, f);
    if (mounted) setState(() {});
  }

  Future<void> _open(String url) async {
    if (!await Prefs.openUrl(url) && mounted) {
      await Clipboard.setData(ClipboardData(text: url));
      _snack(tr('打不開瀏覽器，網址已複製', "Couldn't open a browser. The link was copied"));
    }
  }

  void _licenses() {
    showLicensePage(context: context, applicationName: 'Easy2Link', applicationVersion: _version?.name);
  }

  // ---------- 畫面 ----------
  Widget _group(String title, List<Widget> rows) {
    final p = Palette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: Text(title, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: p.text2)),
        ),
        Material(
          color: p.surface,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12), side: BorderSide(color: p.line)),
          clipBehavior: Clip.antiAlias,
          child: Column(children: [
            for (final (i, r) in rows.indexed) ...[
              if (i > 0) Divider(height: 1, thickness: 1, indent: 16, color: p.line),
              r,
            ],
          ]),
        ),
      ]),
    );
  }

  Widget _row(String title, {String? value, String? note, Color? color, Color? noteColor, VoidCallback? onTap, Widget? trailing}) {
    final p = Palette.of(context);
    return ListTile(
      title: Text(title, style: TextStyle(fontSize: 15, color: color ?? p.text)),
      subtitle: note == null ? null : Text(note, style: TextStyle(fontSize: 12.5, height: 1.4, color: noteColor ?? p.text2)),
      trailing: trailing ??
          (value == null && onTap == null
              ? null
              : Row(mainAxisSize: MainAxisSize.min, children: [
                  if (value != null)
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 170),
                      child: Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 14, color: p.text2)),
                    ),
                  if (onTap != null) Icon(Icons.chevron_right, size: 20, color: p.text3),
                ])),
      onTap: onTap,
    );
  }

  Widget _updateRow() {
    final u = widget.update, prog = widget.updateProgress;
    if (u != null) {
      return _row(
        prog != null
            ? tr('下載新版 ${u.versionName}… ${(prog * 100).round()}%', 'Downloading version ${u.versionName}… ${(prog * 100).round()}%')
            : tr('有新版 ${u.versionName}', 'Version ${u.versionName} is available'),
        note: u.github
            ? tr('從 GitHub 下載，約 ${(u.size / 1048576).round()} MB', 'Downloads from GitHub, about ${(u.size / 1048576).round()} MB')
            : u.lan
            ? tr('從你的電腦下載，約 ${(u.size / 1048576).round()} MB', 'Downloads from your computer, about ${(u.size / 1048576).round()} MB')
            : tr('回到家裡的 Wi-Fi 就能更新', 'Update on your home Wi-Fi'),
        trailing: u.canDownload ? FilledButton(onPressed: prog == null ? widget.onInstall : null, child: Text(tr('更新', 'Update'))) : const SizedBox.shrink(),
      );
    }
    return _row(
      tr('檢查更新', 'Check for updates'),
      note: _checkResult,
      trailing: _checking ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)) : null,
      onTap: _checkUpdate,
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final bound = store.member != null;
    final s = _alerts;
    final on = s?.on ?? false;
    final v = _version;
    return ListView(padding: const EdgeInsets.only(top: 4, bottom: 24), children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
        child: Text(tr('設定', 'Settings'), style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700, color: p.text)),
      ),
      _group(tr('我的電腦', 'My computers'), [
        _row(tr('群組', 'Group'),
            value: bound ? trServer(store.groupName) : tr('還沒綁定', 'Not paired'),
            note: bound && widget.hostCount > 0 ? tr('${widget.hostCount} 台電腦', widget.hostCount == 1 ? '1 computer' : '${widget.hostCount} computers') : null),
        _row(tr('掃描 QR Code', 'Scan QR code'), note: tr('綁定電腦、加好友，或加入朋友的分享', "Pair a computer, add a friend, or join a friend's share"), onTap: widget.onScan),
        _row(tr('用配對碼綁定', 'Use a pairing code'), onTap: widget.onPairCode),
        if (bound) _row(tr('解除綁定', 'Unpair'), color: Theme.of(context).colorScheme.error, onTap: widget.onUnbind),
      ]),
      _group(tr('通知', 'Notifications'), [
        if (Platform.isIOS)
          _row(tr('背景通知', 'Background notifications'),
              value: tr('還不支援', 'Not supported yet'),
              note: tr('iOS 不允許 App 在背景一直連線。App 開著時，「通知」分頁可以看到紀錄。', "iOS doesn't let apps stay connected in the background. While the app is open, see the history in the Notifications tab."))
        else ...[
          SwitchListTile(
            title: Text(tr('接收掛機通知', 'Receive idle alerts'), style: TextStyle(fontSize: 15, color: p.text)),
            subtitle: Text(tr('模擬器關掉、遊戲閃退或畫面停住時', 'When an emulator closes, a game crashes or the screen freezes'), style: TextStyle(fontSize: 12.5, height: 1.4, color: p.text2)),
            value: on,
            onChanged: s == null ? null : _toggleAlerts,
          ),
          if (on && s != null && !s.notifAllowed) _row(tr('通知權限沒有開', "Notifications aren't allowed"), note: tr('現在收不到通知，點這裡打開', "Alerts can't arrive now. Tap to allow"), noteColor: p.warn, onTap: Native.askNotifPermission),
          if (on && s != null && !s.batteryFree)
            _row(tr('省電可能會中斷通知', 'Battery saving may stop notifications'), note: tr('點這裡，把 Easy2Link 的電池用量設為「不限制」', "Tap here and set Easy2Link's battery use to Unrestricted"), noteColor: p.warn, onTap: Native.askBatteryFree),
          _row(tr('鈴聲、震動', 'Sound and vibration'), note: tr('在手機的系統設定調整', "Change in the phone's system settings"), onTap: Native.openNotifSettings),
          if (on && bound) _row(tr('送出測試通知', 'Send a test notification'), onTap: _test),
        ],
      ]),
      _group(tr('觀看', 'Watch'), [
        _row(tr('預設畫質', 'Default quality'), value: qualityLabels[store.quality] ?? store.quality, onTap: _pickQuality),
        _row(tr('每秒格數', 'Frame rate'), value: '${store.fps}', onTap: _pickFps),
      ]),
      _group(tr('顯示', 'Display'), [
        _row(tr('外觀', 'Appearance'), value: _themes[store.theme.value], onTap: _pickTheme),
        _row(tr('語言（Language）', 'Language（語言）'), value: _langs[store.lang.value], onTap: _pickLang),
      ]),
      _group(tr('關於', 'About'), [
        _row(tr('App 版本', 'App version'), value: v == null || v.name.isEmpty ? '—' : tr('${v.name}（${v.code}）', '${v.name} (${v.code})')),
        if (_hostVersion.isNotEmpty) _row(tr('電腦版本', 'Computer version'), value: _hostVersion, note: _hostName),
        if (!Platform.isIOS) _updateRow(),
        _row(tr('使用說明', 'How to use'), onTap: () => _open(isZh ? '$_repo/blob/main/README.zh-TW.md' : '$_repo#readme')),
        _row(tr('回報問題', 'Report a problem'), note: tr('在 GitHub 開一則問題', 'Open an issue on GitHub'), onTap: () => _open('$_repo/issues')),
        _row(tr('開放原始碼授權', 'Open-source licenses'), onTap: _licenses),
      ]),
    ]);
  }
}

/// 換語言後把畫面上所有文字重畫一次（const 的元件不會自己更新）。
void rebuildAll() {
  void visit(Element e) {
    e.markNeedsBuild();
    e.visitChildren(visit);
  }

  WidgetsBinding.instance.rootElement?.visitChildren(visit);
}

/// 字型的授權條款（顯示在「開放原始碼授權」）。
void registerFontLicenses() {
  LicenseRegistry.addLicense(() async* {
    for (final (name, file) in const [('Google Sans', 'GoogleSans'), ('Noto Sans TC', 'NotoSansTC')]) {
      yield LicenseEntryWithLineBreaks([name], await rootBundle.loadString('assets/fonts/$file-OFL.txt'));
    }
  });
}
