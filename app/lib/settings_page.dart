import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'agent_client.dart';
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
  final ValueChanged<AppUpdate?> onUpdateFound;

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
      if (store.member == null) return _snack('要先綁定自己的電腦');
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
      _snack('已送出，幾秒內會跳出通知。點一下通知看看能不能打開');
    } catch (e) {
      _snack('送不出去：$e');
    } finally {
      c.close();
    }
  }

  Future<void> _checkUpdate() async {
    if (_checking) return;
    if (store.member == null) return _snack('要先綁定自己的電腦，新版 App 會從電腦下載');
    setState(() {
      _checking = true;
      _checkResult = null;
    });
    final c = AgentClient(store.member!);
    try {
      await c.connect();
      _hostVersion = '${c.hello['version'] ?? ''}';
      _hostName = '${c.hello['name'] ?? ''}';
      final u = await AppUpdate.fromHello(c);
      widget.onUpdateFound(u);
      _checkResult = u == null ? '已經是最新版' : null;
    } catch (e) {
      _checkResult = '連不到電腦，沒辦法檢查：$e';
    } finally {
      c.close();
      if (mounted) setState(() => _checking = false);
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

  static const _themes = {'system': '跟隨手機', 'light': '白天', 'dark': '黑夜'};

  Future<void> _pickTheme() async {
    final t = await _pick('外觀', [for (final e in _themes.entries) (e.key, e.value, null)], store.theme.value);
    if (t != null) await store.saveTheme(t);
    if (mounted) setState(() {});
  }

  Future<void> _pickQuality() async {
    final q = await _pick(
      '預設畫質',
      [
        for (final e in qualityLabels.entries)
          (e.key, e.value, e.key == '720' ? '建議：清楚又省流量' : quality60.contains(e.key) ? null : '模擬器每秒最多 ${e.key == '900' ? 30 : 24} 格'),
      ],
      store.quality,
    );
    if (q == null) return;
    await store.saveQuality(q, store.fps);
    if (mounted) setState(() {});
  }

  Future<void> _pickFps() async {
    final f = await _pick('每秒格數', const [(30, '30', '比較省電、省流量'), (60, '60', '動作比較順；模擬器要選 720p 或 540p')], store.fps);
    if (f == null) return;
    await store.saveQuality(store.quality, f);
    if (mounted) setState(() {});
  }

  Future<void> _open(String url) async {
    if (!await Prefs.openUrl(url) && mounted) {
      await Clipboard.setData(ClipboardData(text: url));
      _snack('打不開瀏覽器，網址已複製');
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
        prog != null ? '下載新版 ${u.versionName}… ${(prog * 100).round()}%' : '有新版 ${u.versionName}',
        note: u.lan ? '從你的電腦下載，約 ${(u.size / 1048576).round()} MB' : '回到家裡的 Wi-Fi 就能更新',
        trailing: u.lan ? FilledButton(onPressed: prog == null ? widget.onInstall : null, child: const Text('更新')) : const SizedBox.shrink(),
      );
    }
    return _row(
      '檢查更新',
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
        child: Text('設定', style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700, color: p.text)),
      ),
      _group('我的電腦', [
        _row('群組', value: bound ? store.groupName : '還沒綁定', note: bound && widget.hostCount > 0 ? '${widget.hostCount} 台電腦' : null),
        _row('掃描 QR Code', note: '綁定電腦、加好友，或加入朋友的分享', onTap: widget.onScan),
        _row('用配對碼綁定', onTap: widget.onPairCode),
        if (bound) _row('解除綁定', color: Theme.of(context).colorScheme.error, onTap: widget.onUnbind),
      ]),
      _group('通知', [
        if (Platform.isIOS)
          _row('背景通知', value: '還不支援', note: 'iOS 不允許 App 在背景一直連線。App 開著時，「通知」分頁可以看到紀錄。')
        else ...[
          SwitchListTile(
            title: Text('接收掛機通知', style: TextStyle(fontSize: 15, color: p.text)),
            subtitle: Text('模擬器關掉、遊戲閃退或畫面停住時', style: TextStyle(fontSize: 12.5, height: 1.4, color: p.text2)),
            value: on,
            onChanged: s == null ? null : _toggleAlerts,
          ),
          if (on && s != null && !s.notifAllowed) _row('通知權限沒有開', note: '現在收不到通知，點這裡打開', noteColor: p.warn, onTap: Native.askNotifPermission),
          if (on && s != null && !s.batteryFree)
            _row('省電可能會中斷通知', note: '點這裡，把 Easy2Link 的電池用量設為「不限制」', noteColor: p.warn, onTap: Native.askBatteryFree),
          _row('鈴聲、震動', note: '在手機的系統設定調整', onTap: Native.openNotifSettings),
          if (on && bound) _row('送出測試通知', onTap: _test),
        ],
      ]),
      _group('觀看', [
        _row('預設畫質', value: qualityLabels[store.quality] ?? store.quality, onTap: _pickQuality),
        _row('每秒格數', value: '${store.fps}', onTap: _pickFps),
      ]),
      _group('顯示', [_row('外觀', value: _themes[store.theme.value], onTap: _pickTheme)]),
      _group('關於', [
        _row('App 版本', value: v == null || v.name.isEmpty ? '—' : '${v.name}（${v.code}）'),
        if (_hostVersion.isNotEmpty) _row('電腦版本', value: _hostVersion, note: _hostName),
        if (!Platform.isIOS) _updateRow(),
        _row('使用說明', onTap: () => _open('$_repo#readme')),
        _row('回報問題', note: '在 GitHub 開一則問題', onTap: () => _open('$_repo/issues')),
        _row('開放原始碼授權', onTap: _licenses),
      ]),
    ]);
  }
}

/// 字型的授權條款（顯示在「開放原始碼授權」）。
void registerFontLicenses() {
  LicenseRegistry.addLicense(() async* {
    for (final (name, file) in const [('Google Sans', 'GoogleSans'), ('Noto Sans TC', 'NotoSansTC')]) {
      yield LicenseEntryWithLineBreaks([name], await rootBundle.loadString('assets/fonts/$file-OFL.txt'));
    }
  });
}
