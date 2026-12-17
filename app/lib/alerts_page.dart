import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';

import 'agent_client.dart';
import 'native.dart';
import 'store.dart';
import 'theme.dart';
import 'viewer_page.dart';

const okAlertKinds = {'recovered', 'relaunched', 'test'};

/// 「通知」分頁：群組裡所有電腦的通知紀錄，點一則可以看內容、直接觀看或重開。
class AlertsPage extends StatefulWidget {
  const AlertsPage({super.key, required this.active, required this.onOpenSettings, required this.onScan});

  /// 目前正顯示這一頁（切過來時重新讀取）
  final bool active;
  final VoidCallback onOpenSettings, onScan;

  @override
  State<AlertsPage> createState() => _AlertsPageState();
}

Future<T> _withClient<T>(Future<T> Function(AgentClient c) f) async {
  final c = AgentClient(store.member!);
  try {
    await c.connect();
    return await f(c);
  } finally {
    c.close();
  }
}

String _time(int t) {
  final d = DateTime.fromMillisecondsSinceEpoch(t);
  final now = DateTime.now();
  String two(int n) => n.toString().padLeft(2, '0');
  final hm = '${two(d.hour)}:${two(d.minute)}';
  return d.year == now.year && d.month == now.month && d.day == now.day ? hm : '${d.month}/${d.day} $hm';
}

class _AlertsPageState extends State<AlertsPage> with WidgetsBindingObserver {
  AlertsState? _state;
  List<Map<String, dynamic>> _alerts = [];
  bool _loading = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _refreshState();
  }

  @override
  void didUpdateWidget(AlertsPage old) {
    super.didUpdateWidget(old);
    if (widget.active && !old.active) {
      _refreshState();
      _load();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  // 從系統設定（通知權限、省電）回來時更新狀態
  @override
  void didChangeAppLifecycleState(AppLifecycleState s) {
    if (s != AppLifecycleState.resumed) return;
    _refreshState();
    if (widget.active) _load();
  }

  Future<void> _refreshState() async {
    final s = await Native.alertsState();
    if (mounted) setState(() => _state = s);
  }

  Future<void> _load() async {
    if (store.member == null || _loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await _withClient((c) => c.alerts());
      if (mounted) setState(() => _alerts = list.reversed.toList());
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  void _snack(String t) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(t)));

  Future<void> _clear() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('清除通知紀錄？'),
        content: const Text('會清除群組裡所有電腦的通知紀錄，監控設定不受影響。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('清除')),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await _withClient((c) => c.alertsClear());
      if (mounted) setState(() => _alerts = []);
      _snack('已清除');
    } catch (e) {
      _snack('清除失敗：$e');
    }
  }

  /// 收不到通知的原因，只在有問題時顯示
  Widget? _notice(Palette p) {
    if (Platform.isIOS) {
      return _warn(p, 'iPhone 還收不到背景通知，App 開著時可以在這裡看紀錄', null, null);
    }
    final s = _state;
    if (s == null) return null;
    if (!s.on) return _warn(p, '這支手機沒有開啟掛機通知', '去開啟', widget.onOpenSettings);
    if (!s.notifAllowed) return _warn(p, '通知權限沒有開，收不到通知', '打開', Native.askNotifPermission);
    if (!s.batteryFree) return _warn(p, '手機省電時可能會中斷通知', '設定', Native.askBatteryFree);
    return null;
  }

  Widget _warn(Palette p, String text, String? btn, VoidCallback? onTap) => Container(
        margin: const EdgeInsets.fromLTRB(16, 0, 16, 12),
        padding: const EdgeInsets.fromLTRB(14, 6, 6, 6),
        constraints: const BoxConstraints(minHeight: 52),
        decoration: BoxDecoration(color: p.warn.withValues(alpha: .1), borderRadius: BorderRadius.circular(12)),
        child: Row(children: [
          Icon(Icons.warning_amber_rounded, color: p.warn, size: 20),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: TextStyle(color: p.text, fontSize: 13.5))),
          if (btn != null) TextButton(onPressed: onTap, child: Text(btn)),
        ]),
      );

  Widget _blank(Palette p, String title, String body, {Widget? action}) => Padding(
        padding: const EdgeInsets.fromLTRB(40, 72, 40, 24),
        child: Column(children: [
          Icon(Icons.notifications_none, size: 40, color: p.text3),
          const SizedBox(height: 14),
          Text(title, style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600, color: p.text)),
          const SizedBox(height: 6),
          Text(body, textAlign: TextAlign.center, style: TextStyle(fontSize: 13.5, height: 1.5, color: p.text2)),
          if (action != null) ...[const SizedBox(height: 16), action],
        ]),
      );

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final err = Theme.of(context).colorScheme.error;
    final bound = store.member != null;
    final notice = bound ? _notice(p) : null;
    return Column(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 4, 8),
        child: Row(children: [
          Expanded(child: Text('通知', style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700, color: p.text))),
          if (_alerts.isNotEmpty) IconButton(onPressed: _clear, icon: const Icon(Icons.delete_sweep_outlined), tooltip: '清除紀錄', color: p.text),
          const SizedBox(height: 48),
        ]),
      ),
      SizedBox(height: 2, child: _loading ? const LinearProgressIndicator(minHeight: 2) : null),
      Expanded(
        child: RefreshIndicator(
          onRefresh: _load,
          child: ListView(physics: const AlwaysScrollableScrollPhysics(), padding: const EdgeInsets.only(top: 8, bottom: 24), children: [
            if (notice != null) notice,
            if (!bound)
              _blank(p, '還沒有綁定電腦', '綁定後，模擬器出狀況時會通知你。', action: FilledButton(onPressed: widget.onScan, child: const Text('掃描 QR Code')))
            else if (_error != null)
              _blank(p, '讀不到通知紀錄', _error!, action: OutlinedButton(onPressed: _load, child: const Text('重試')))
            else if (!_loading && _alerts.isEmpty)
              _blank(p, '目前沒有通知', '在「裝置」按模擬器右邊的 ⋮，選「掛機監控」，出狀況時就會通知你。'),
            for (final a in _alerts)
              ListTile(
                contentPadding: const EdgeInsets.symmetric(horizontal: 20),
                leading: Icon(
                  okAlertKinds.contains(a['kind']) ? Icons.check_circle_outline : Icons.error_outline,
                  color: okAlertKinds.contains(a['kind']) ? p.live : err,
                ),
                title: Text('${a['name'] ?? ''}：${a['text'] ?? ''}', maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 15, color: p.text)),
                subtitle: Text([a['hostName'], a['error']].where((x) => x != null && '$x'.isNotEmpty).join('，'),
                    maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(color: p.text2, fontSize: 12.5)),
                trailing: Text(_time((a['t'] as num?)?.toInt() ?? 0), style: TextStyle(fontSize: 12.5, color: p.text3)),
                onTap: () => showAlertSheet(context, a.map((k, v) => MapEntry(k, '${v ?? ''}'))),
              ),
          ]),
        ),
      ),
    ]);
  }
}

/// 一則通知的內容：發生什麼事、那台模擬器現在的畫面，以及可以馬上做的事。
/// 從手機通知點進來、在紀錄裡點一則，都是用這個。
Future<void> showAlertSheet(BuildContext context, Map<String, String> a) async {
  final nav = Navigator.of(context);
  final messenger = ScaffoldMessenger.of(context);
  final host = a['host'] ?? '', device = a['device'] ?? '', name = a['name'] ?? '';
  final v = await showModalBottomSheet<String>(context: context, isScrollControlled: true, builder: (_) => _AlertSheet(a));
  if (v == null) return;
  if (v == 'watch') {
    await nav.push(MaterialPageRoute(
      builder: (_) => ViewerPage(endpoint: store.member!, hostId: host, deviceId: device, deviceName: name, hostName: a['hostName'] ?? ''),
    ));
    return;
  }
  void snack(String t) => messenger
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(t)));
  final label = {'game': '啟動遊戲', 'on': '開機', 'restart': '重新啟動'}[v]!;
  snack('$label中…');
  try {
    await _withClient((c) => v == 'game' ? c.launchGame(host, device) : c.setPower(host, device, true, restart: v == 'restart'));
    snack('$label：已送出');
  } catch (e) {
    snack('$label失敗：$e');
  }
}

class _AlertSheet extends StatefulWidget {
  const _AlertSheet(this.a);
  final Map<String, String> a;

  @override
  State<_AlertSheet> createState() => _AlertSheetState();
}

class _AlertSheetState extends State<_AlertSheet> {
  Uint8List? _img;
  bool _loading = false;
  late final String _device = widget.a['device'] ?? '';

  @override
  void initState() {
    super.initState();
    if (_device.isNotEmpty) _thumb();
  }

  Future<void> _thumb() async {
    _loading = true;
    try {
      final d = await _withClient((c) => c.thumb(widget.a['host'] ?? '', _device));
      if (mounted && d != null) setState(() => _img = base64Decode(d));
    } catch (_) {
      // 模擬器關著就沒有畫面
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final a = widget.a;
    final kind = a['kind'] ?? '';
    final test = _device.isEmpty;
    final ok = okAlertKinds.contains(kind) || kind.isEmpty;
    final t = int.tryParse(a['t'] ?? '') ?? 0;
    final where = [if ((a['hostName'] ?? '').isNotEmpty) a['hostName']!, if (t > 0) _time(t)].join('，');
    Widget act(IconData i, String label, String v) =>
        ListTile(contentPadding: const EdgeInsets.symmetric(horizontal: 20), leading: Icon(i), title: Text(label), onTap: () => Navigator.pop(context, v));
    return SafeArea(
      child: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 20, 20, 12),
            child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Icon(ok ? Icons.check_circle : Icons.error, size: 24, color: ok ? p.live : Theme.of(context).colorScheme.error),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(test ? '測試成功' : a['name'] ?? '', style: TextStyle(fontSize: 19, height: 1.25, fontWeight: FontWeight.w700, color: p.text)),
                  const SizedBox(height: 4),
                  Text(test ? '這支手機收得到通知，點了也打得開。' : a['text'] ?? '', style: TextStyle(fontSize: 15, color: p.text)),
                  if ((a['error'] ?? '').isNotEmpty) Text(a['error']!, style: TextStyle(fontSize: 13, color: p.text2)),
                  const SizedBox(height: 4),
                  Text(where, style: TextStyle(fontSize: 13, color: p.text2)),
                ]),
              ),
            ]),
          ),
          if (!test) ...[
            if (_img != null || _loading)
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 0, 20, 12),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(12),
                  child: AspectRatio(
                    aspectRatio: 16 / 9,
                    child: ColoredBox(
                      color: p.thumb,
                      child: _img != null ? Image.memory(_img!, fit: BoxFit.contain) : const Center(child: SizedBox(width: 24, height: 24, child: CircularProgressIndicator(strokeWidth: 2))),
                    ),
                  ),
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
              child: FilledButton.icon(
                style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(48)),
                onPressed: () => Navigator.pop(context, 'watch'),
                icon: const Icon(Icons.play_arrow),
                label: const Text('觀看'),
              ),
            ),
            act(Icons.sports_esports_outlined, '啟動遊戲', 'game'),
            act(Icons.power_settings_new, '開機', 'on'),
            act(Icons.restart_alt, '重新啟動模擬器', 'restart'),
          ] else
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 4, 20, 12),
              child: FilledButton(style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(48)), onPressed: () => Navigator.pop(context), child: const Text('好')),
            ),
          const SizedBox(height: 8),
        ]),
      ),
    );
  }
}

/// 長按模擬器 →「掛機監控」的設定視窗。
Future<void> showMonitorDialog(BuildContext context, EmuHost h, EmuDevice d) async {
  final messenger = ScaffoldMessenger.of(context);
  Map<String, dynamic> item = {};
  try {
    final c = AgentClient(store.member!);
    try {
      await c.connect();
      item = (await c.monitorGet(h.id))[d.id] ?? {};
    } finally {
      c.close();
    }
  } catch (e) {
    messenger.showSnackBar(SnackBar(content: Text('讀取監控設定失敗：$e')));
    return;
  }
  if (!context.mounted) return;
  var enabled = item['enabled'] == true;
  var frozen = (item['frozenMin'] as num?)?.toInt() ?? 10;
  var auto = item['autoRelaunch'] == true;
  var snap = (item['snapMin'] as num?)?.toInt() ?? 0;
  var net = item['netCheck'] != false;
  var scr = item['screenCheck'] != false;
  final pkg = item['pkg'] as String?;
  final ok = await showDialog<bool>(
    context: context,
    builder: (c) => StatefulBuilder(
      builder: (c, set) => AlertDialog(
        title: Text('掛機監控：${d.name}'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('開啟監控'), value: enabled, onChanged: (v) => set(() => enabled = v)),
            Text(pkg != null ? '監控的遊戲：$pkg' : '開啟時會記下模擬器目前畫面上的遊戲，請先讓它停在遊戲畫面。', style: const TextStyle(fontSize: 12)),
            const SizedBox(height: 12),
            DropdownButtonFormField<int>(
              initialValue: const [0, 5, 10, 20, 30, 60].contains(frozen) ? frozen : 10,
              decoration: const InputDecoration(labelText: '畫面停住多久要通知'),
              items: const [
                DropdownMenuItem(value: 0, child: Text('不檢查')),
                DropdownMenuItem(value: 5, child: Text('5 分鐘')),
                DropdownMenuItem(value: 10, child: Text('10 分鐘')),
                DropdownMenuItem(value: 20, child: Text('20 分鐘')),
                DropdownMenuItem(value: 30, child: Text('30 分鐘')),
                DropdownMenuItem(value: 60, child: Text('60 分鐘')),
              ],
              onChanged: (v) => set(() => frozen = v ?? 10),
            ),
            const SizedBox(height: 8),
            DropdownButtonFormField<int>(
              initialValue: const [0, 15, 30, 60, 120].contains(snap) ? snap : 0,
              decoration: const InputDecoration(labelText: '定時截圖傳到手機'),
              items: const [
                DropdownMenuItem(value: 0, child: Text('不傳')),
                DropdownMenuItem(value: 15, child: Text('每 15 分鐘')),
                DropdownMenuItem(value: 30, child: Text('每 30 分鐘')),
                DropdownMenuItem(value: 60, child: Text('每 1 小時')),
                DropdownMenuItem(value: 120, child: Text('每 2 小時')),
              ],
              onChanged: (v) => set(() => snap = v ?? 0),
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('遊戲斷線時通知'),
              subtitle: const Text('畫面還在，但遊戲已經和伺服器斷線', style: TextStyle(fontSize: 12)),
              value: net,
              onChanged: (v) => set(() => net = v),
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('畫面辨識死亡、斷線'),
              subtitle: const Text('讀畫面上的字（例如「復活」「重新連線」），關鍵字在電腦控制台可以改', style: TextStyle(fontSize: 12)),
              value: scr,
              onChanged: (v) => set(() => scr = v),
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('自動重開遊戲'),
              subtitle: const Text('遊戲掉回桌面就重新打開；模擬器被關掉就開機再開遊戲', style: TextStyle(fontSize: 12)),
              value: auto,
              onChanged: (v) => set(() => auto = v),
            ),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('儲存')),
        ],
      ),
    ),
  );
  if (ok != true) return;
  try {
    final c = AgentClient(store.member!);
    try {
      await c.connect();
      final r = await c.monitorSet(h.id, d.id, {'enabled': enabled, 'frozenMin': frozen, 'snapMin': snap, 'netCheck': net, 'screenCheck': scr, 'autoRelaunch': auto});
      final st = await Native.alertsState();
      messenger.showSnackBar(SnackBar(
        content: Text(!enabled
            ? '已關閉「${d.name}」的監控'
            : r['pkg'] == null
                ? '已開啟監控（目前不在遊戲畫面，只會通知模擬器關掉或畫面停住）'
                : st.on
                    ? '已開啟監控：${r['pkg']}'
                    : '已開啟監控。記得到「設定」打開「接收掛機通知」'),
      ));
    } finally {
      c.close();
    }
  } catch (e) {
    messenger.showSnackBar(SnackBar(content: Text('儲存失敗：$e')));
  }
}

/// 長按模擬器 →「存成範例畫面」：剛好看到死亡、斷線畫面時存下來，順便看看文字辨識認不認得。
Future<void> showSampleDialog(BuildContext context, EmuHost h, EmuDevice d) async {
  String? busy;
  Map<String, dynamic>? res;
  String? err;
  await showDialog<void>(
    context: context,
    builder: (c) => StatefulBuilder(builder: (c, set) {
      Future<void> save(String label) async {
        set(() { busy = label; err = null; res = null; });
        try {
          final cl = AgentClient(store.member!);
          try {
            await cl.connect();
            final r = await cl.sampleSave(h.id, d.id, label);
            set(() => res = r);
          } finally {
            cl.close();
          }
        } catch (e) {
          set(() => err = '$e');
        }
        set(() => busy = null);
      }

      Widget btn(String label, String text) => OutlinedButton(onPressed: busy == null ? () => save(label) : null, child: Text(busy == label ? '處理中…' : text));
      final r = res;
      final match = r?['match'] as Map?;
      final lines = ((r?['lines'] as List?) ?? []).join('｜');
      return AlertDialog(
        title: Text('存成範例：${d.name}'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text('看到角色死亡或斷線的畫面時按一下，會把畫面存到那台電腦，並讀出上面的字。只截圖，不會操作遊戲。', style: TextStyle(fontSize: 12)),
            const SizedBox(height: 10),
            Wrap(spacing: 8, runSpacing: 4, children: [btn('death', '角色死亡'), btn('dc', '斷線'), btn('normal', '正常掛機'), btn('other', '其他')]),
            if (err != null) Padding(padding: const EdgeInsets.only(top: 8), child: Text(err!, style: TextStyle(color: Theme.of(c).colorScheme.error))),
            if (r != null) ...[
              const SizedBox(height: 10),
              if (r['img'] is String) ClipRRect(borderRadius: BorderRadius.circular(6), child: Image.memory(base64Decode(r['img'] as String), gaplessPlayback: true)),
              const SizedBox(height: 6),
              Text(
                r['unavailable'] != null
                    ? '那台電腦不能做文字辨識：${r['unavailable']}'
                    : match != null
                        ? '會判定為「${match['kind'] == 'death' ? '角色死亡' : '斷線'}」（認出「${match['word']}」）'
                        : '沒有命中關鍵字（這個畫面不會觸發通知）',
                style: const TextStyle(fontWeight: FontWeight.w700),
              ),
              Text('讀到的字：${lines.isEmpty ? '（沒有）' : lines}', style: const TextStyle(fontSize: 12)),
              Text('已存到：${r['dir']}', style: const TextStyle(fontSize: 12)),
            ],
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.pop(c), child: const Text('關閉'))],
      );
    }),
  );
}
