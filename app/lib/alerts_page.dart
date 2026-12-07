import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';

import 'agent_client.dart';
import 'native.dart';
import 'store.dart';
import 'theme.dart';
import 'viewer_page.dart';

const _okKinds = {'recovered', 'relaunched', 'test'};

/// 掛機通知：開關手機通知，看群組裡所有電腦的通知紀錄，直接觀看或重開。
class AlertsPage extends StatefulWidget {
  const AlertsPage({super.key, this.focus});

  /// 從通知點進來：{host, device, name}
  final Map<String, String>? focus;

  @override
  State<AlertsPage> createState() => _AlertsPageState();
}

class _AlertsPageState extends State<AlertsPage> with WidgetsBindingObserver {
  AlertsState? _state;
  List<Map<String, dynamic>> _alerts = [];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _refreshState();
    _load();
    if (widget.focus != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _actions(widget.focus!['host']!, widget.focus!['device']!, widget.focus!['name'] ?? ''));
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
    if (s == AppLifecycleState.resumed) _refreshState();
  }

  Future<void> _refreshState() async {
    final s = await Native.alertsState();
    if (mounted) setState(() => _state = s);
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

  Future<void> _load() async {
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

  Future<void> _toggle(bool on) async {
    if (on) {
      final s = await Native.alertsState();
      if (!s.notifAllowed) await Native.askNotifPermission();
      await Native.alertsStart();
    } else {
      await Native.alertsStop();
    }
    await Future.delayed(const Duration(milliseconds: 400));
    _refreshState();
  }

  Future<void> _test() async {
    try {
      await _withClient((c) => c.alertTest());
      _snack('已送出測試通知，幾秒內手機應該會跳出通知');
      Future.delayed(const Duration(seconds: 3), _load);
    } catch (e) {
      _snack('失敗：$e');
    }
  }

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

  Future<void> _actions(String host, String device, String name) async {
    if (device.isEmpty) return;
    final v = await showModalBottomSheet<String>(
      context: context,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(title: Text(name, style: const TextStyle(fontWeight: FontWeight.w700))),
          ListTile(leading: const Icon(Icons.play_arrow_outlined), title: const Text('觀看'), onTap: () => Navigator.pop(c, 'watch')),
          ListTile(leading: const Icon(Icons.sports_esports_outlined), title: const Text('啟動遊戲'), onTap: () => Navigator.pop(c, 'game')),
          ListTile(leading: const Icon(Icons.power_settings_new), title: const Text('開機'), onTap: () => Navigator.pop(c, 'on')),
          ListTile(leading: const Icon(Icons.restart_alt), title: const Text('重新啟動模擬器'), onTap: () => Navigator.pop(c, 'restart')),
        ]),
      ),
    );
    if (v == null || !mounted) return;
    if (v == 'watch') {
      await Navigator.of(context).push(MaterialPageRoute(
        builder: (_) => ViewerPage(endpoint: store.member!, hostId: host, deviceId: device, deviceName: name, hostName: ''),
      ));
      return;
    }
    final label = {'game': '啟動遊戲', 'on': '開機', 'restart': '重新啟動'}[v]!;
    _snack('$label中…');
    try {
      await _withClient((c) async {
        if (v == 'game') {
          await c.launchGame(host, device);
        } else {
          await c.setPower(host, device, true, restart: v == 'restart');
        }
      });
      _snack('$label：已送出');
    } catch (e) {
      _snack('$label失敗：$e');
    }
  }

  String _time(int t) {
    final d = DateTime.fromMillisecondsSinceEpoch(t);
    final now = DateTime.now();
    String two(int n) => n.toString().padLeft(2, '0');
    final hm = '${two(d.hour)}:${two(d.minute)}';
    return d.year == now.year && d.month == now.month && d.day == now.day ? hm : '${d.month}/${d.day} $hm';
  }

  Widget _setup(Palette p) {
    if (Platform.isIOS) {
      // iOS 不允許 App 在背景一直連線，Android 的背景通知服務在這裡沒辦法用
      return Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
        child: Text('iPhone 目前還收不到背景通知（iOS 不允許 App 在背景一直連線）。\nApp 開著時，下面會顯示群組裡所有電腦的通知紀錄；推播通知之後會加上。',
            style: TextStyle(color: p.text2, fontSize: 13)),
      );
    }
    final s = _state;
    final on = s?.on ?? false;
    final rows = <Widget>[
      SwitchListTile(
        contentPadding: EdgeInsets.zero,
        title: const Text('在這支手機接收掛機通知'),
        subtitle: Text('模擬器被關掉、遊戲掉回桌面、畫面停住時通知你', style: TextStyle(color: p.text2, fontSize: 12)),
        value: on,
        onChanged: s == null ? null : _toggle,
      ),
    ];
    if (on && s != null && !s.notifAllowed) {
      rows.add(_warn(p, '通知權限沒有開，收不到通知', '允許', Native.askNotifPermission));
    }
    if (on && s != null && !s.batteryFree) {
      rows.add(_warn(p, '手機省電時可能會切斷背景連線，建議設為「不限制」', '設定', Native.askBatteryFree));
    }
    if (on) {
      rows.add(Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Text('要監控哪個模擬器：在清單長按模擬器 →「掛機監控」。', style: TextStyle(color: p.text3, fontSize: 12)),
      ));
      rows.add(Align(alignment: Alignment.centerLeft, child: OutlinedButton(onPressed: _test, child: const Text('送出測試通知'))));
    }
    return Padding(padding: const EdgeInsets.fromLTRB(16, 4, 16, 8), child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: rows));
  }

  Widget _warn(Palette p, String text, String btn, VoidCallback onTap) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Row(children: [
          Icon(Icons.warning_amber_rounded, color: p.warn, size: 18),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: TextStyle(color: p.text, fontSize: 13))),
          TextButton(onPressed: onTap, child: Text(btn)),
        ]),
      );

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final err = Theme.of(context).colorScheme.error;
    return Scaffold(
      appBar: AppBar(title: const Text('掛機通知'), actions: [
        if (_alerts.isNotEmpty) IconButton(onPressed: _clear, icon: const Icon(Icons.delete_sweep_outlined), tooltip: '清除紀錄'),
        IconButton(onPressed: _load, icon: const Icon(Icons.refresh), tooltip: '重新整理'),
      ]),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(children: [
          _setup(p),
          Container(height: 1, color: p.line),
          SizedBox(height: 2, child: _loading ? const LinearProgressIndicator(minHeight: 2) : null),
          if (_error != null) Padding(padding: const EdgeInsets.all(16), child: Text(_error!, style: TextStyle(color: err))),
          if (!_loading && _error == null && _alerts.isEmpty)
            Padding(padding: const EdgeInsets.all(24), child: Text('還沒有通知', textAlign: TextAlign.center, style: TextStyle(color: p.text3))),
          for (final a in _alerts)
            ListTile(
              leading: Icon(
                _okKinds.contains(a['kind']) ? Icons.check_circle_outline : Icons.error_outline,
                color: _okKinds.contains(a['kind']) ? p.live : err,
              ),
              title: Text('${a['name'] ?? ''}：${a['text'] ?? ''}', maxLines: 2, overflow: TextOverflow.ellipsis),
              subtitle: Text([_time((a['t'] as num?)?.toInt() ?? 0), a['hostName'], a['error']].where((x) => x != null && '$x'.isNotEmpty).join(' · '),
                  style: TextStyle(color: p.text3, fontSize: 12)),
              onTap: () => _actions('${a['host'] ?? ''}', '${a['device'] ?? ''}', '${a['name'] ?? ''}'),
            ),
          const SizedBox(height: 24),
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
                    : '已開啟監控。記得在選單「掛機通知」打開手機通知'),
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
