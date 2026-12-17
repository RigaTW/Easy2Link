import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'agent_client.dart';
import 'alerts_page.dart';
import 'desktop_picker.dart';
import 'live_thumb.dart';
import 'native.dart';
import 'prefs.dart';
import 'scan_page.dart';
import 'settings_page.dart';
import 'store.dart';
import 'theme.dart';
import 'viewer_page.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
  registerFontLicenses();
  runApp(const Easy2LinkApp());
}

class Easy2LinkApp extends StatelessWidget {
  const Easy2LinkApp({super.key});

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<String>(
      valueListenable: store.theme,
      builder: (_, t, __) => MaterialApp(
        title: 'Easy2Link',
        debugShowCheckedModeBanner: false,
        // 系統內建的文字（授權頁、返回、複製貼上…）也用中文
        locale: const Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant', countryCode: 'TW'),
        supportedLocales: const [Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant', countryCode: 'TW')],
        localizationsDelegates: GlobalMaterialLocalizations.delegates,
        theme: Palette.light.theme(Brightness.light),
        darkTheme: Palette.dark.theme(Brightness.dark),
        themeMode: t == 'light' ? ThemeMode.light : t == 'dark' ? ThemeMode.dark : ThemeMode.system,
        home: const HomePage(),
      ),
    );
  }
}

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> with WidgetsBindingObserver {
  bool _ready = false;
  /// 下方分頁：0 裝置、1 通知、2 設定
  int _tab = 0;
  /// 還沒看過的通知數
  int _unread = 0;
  bool _loading = false;
  String? _error;
  List<EmuHost> _hosts = [];
  String _via = 'lan';
  final Set<String> _busy = {};
  /// 上方電腦按鈕選到的電腦（null＝全部）
  String? _hostFilter;
  bool _showAllOff = false;
  final Map<String, Uint8List> _thumbs = {};
  /// 上次收到縮圖的時間（電腦螢幕 15 秒更新一次就好）
  final Map<String, DateTime> _thumbGot = {};
  /// 即時縮圖：在家裡時，清單最上面幾台開著的模擬器直接播 360p 小串流
  final Map<String, LiveThumb> _live = {};
  /// 大預覽時一個畫面放得下的卡片比較少，同時播的也少一點
  int get _liveMax => _big ? 3 : 4;
  /// 卡片種類：all／emu（只看模擬器）／desk（只看電腦螢幕）
  String _kind = 'all';
  /// 大預覽：一張張滿版的 16:9 卡片
  bool _big = false;
  bool _kindOk(EmuDevice d) => _kind == 'all' || (_kind == 'desk') == (d.product == 'desktop');
  Timer? _thumbTimer;
  bool _thumbsBusy = false;
  bool _foreground = true;
  /// 電腦上有比較新的手機 App
  AppUpdate? _update;
  double? _updateProgress;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Future.wait([Prefs.get('home.kind'), Prefs.get('home.big')]).then((v) {
      if (!mounted) return;
      setState(() {
        if (const ['all', 'emu', 'desk'].contains(v[0])) _kind = v[0]!;
        _big = v[1] == '1';
      });
    });
    Native.onAlertTapped(_checkLaunchAlert);
    store.load().then((_) {
      setState(() => _ready = true);
      _load();
      _checkLaunchAlert();
    });
    // 縮圖：在家裡（區網）每 3 秒更新；在外面經由公共中繼站時每 20 秒（中繼站傳圖片比較慢，也有流量限制）
    _thumbTimer = Timer.periodic(const Duration(seconds: 3), (t) {
      final active = _foreground && _tab == 0 && ModalRoute.of(context)?.isCurrent == true;
      _syncLive(active && _via == 'lan');
      if (!active || _loading) return;
      if (_via != 'lan' && t.tick % 7 != 0) return;
      _refreshThumbs();
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    Native.onAlertTapped(null);
    _thumbTimer?.cancel();
    _thumbClient?.close();
    _stopLive();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState s) {
    _foreground = s == AppLifecycleState.resumed;
    if (!_foreground) {
      // 到背景：關掉抓縮圖的連線，回來再連
      _thumbClient?.close();
      _thumbClient = null;
      _stopLive();
    }
    if (_foreground && _ready) _checkLaunchAlert();
  }

  /// 從通知點進來：回到「通知」分頁，顯示那則通知的內容和可以做的事。
  Future<void> _checkLaunchAlert() async {
    if (!_ready) return; // 設定還沒讀完，讀完會再檢查一次
    final a = await Native.takeLaunchAlert();
    if (a == null || store.member == null || !mounted) return;
    Navigator.of(context).popUntil((r) => r.isFirst);
    _goTab(1);
    if (a['kind'] == 'service') return; // 常駐通知：看紀錄就好
    await showAlertSheet(context, a);
  }

  void _goTab(int i) {
    if (i == 1) {
      _unread = 0;
      Prefs.set('alerts.seen', '${DateTime.now().millisecondsSinceEpoch}');
    }
    if (i != 0) _stopLive();
    setState(() => _tab = i);
  }

  /// 上次看過「通知」之後又來了幾則（只算出狀況的）
  Future<void> _countUnread(AgentClient client) async {
    try {
      final list = await client.alerts();
      final raw = await Prefs.get('alerts.seen');
      if (raw == null) {
        // 第一次使用這個版本：舊的紀錄不算未讀
        await Prefs.set('alerts.seen', '${DateTime.now().millisecondsSinceEpoch}');
        return;
      }
      final seen = int.tryParse(raw) ?? 0;
      final n = list.where((a) => !okAlertKinds.contains(a['kind']) && ((a['t'] as num?)?.toInt() ?? 0) > seen).length;
      if (mounted && _tab != 1) setState(() => _unread = n);
    } catch (_) {}
  }

  Future<void> _installUpdate() async {
    final u = _update;
    if (u == null || _updateProgress != null) return;
    if (!u.lan) {
      _snack('在外面不能下載，回到家裡的 Wi-Fi 再按一次');
      return;
    }
    setState(() => _updateProgress = 0);
    try {
      final path = await u.download((v) {
        if (mounted) setState(() => _updateProgress = v);
      });
      final r = await Native.installApk(path);
      if (r == 'permission') _snack('請允許 Easy2Link「安裝不明應用程式」，回來後再按一次更新');
    } catch (e) {
      _snack('更新失敗：$e');
    } finally {
      if (mounted) setState(() => _updateProgress = null);
    }
  }

  bool get _empty => store.member == null && store.guests.isEmpty;

  Future<void> _load() async {
    final ep = store.member;
    if (ep == null) {
      setState(() => _hosts = []);
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    final client = AgentClient(ep);
    try {
      await client.connect();
      // 先顯示已經回來的電腦（這台通常最快），其他的回來一台補一台
      final parts = <EmuHost>[];
      final hosts = await client.listHosts(onPart: (got) {
        for (final h in got) {
          final i = parts.indexWhere((x) => x.id == h.id);
          if (i >= 0) {
            parts[i] = h;
          } else {
            parts.add(h);
          }
        }
        if (mounted) setState(() => _hosts = [...parts]);
      });
      await store.saveMember(ep, store.groupName); // 記住連得上的位址順序與網路身分
      final up = await AppUpdate.fromHello(client);
      if (mounted) setState(() => _update = up);
      if (mounted) {
        setState(() {
          _hosts = hosts;
          _via = client.via;
          if (_hostFilter != null && !hosts.any((h) => h.id == _hostFilter)) _hostFilter = null;
        });
      }
      if (mounted) setState(() => _loading = false);
      _countUnread(client);
      await _loadThumbs(client, hosts);
    } catch (e) {
      if (mounted) setState(() => _error = e.toString());
    } finally {
      client.close();
      if (mounted) setState(() => _loading = false);
    }
  }

  /// 各台模擬器的縮圖同時要（各自回來就各自更新）
  Future<void> _loadThumbs(AgentClient client, List<EmuHost> hosts) async {
    await Future.wait([
      for (final h in hosts)
        if (!h.friend)
          for (final d in h.devices.where((d) => d.online && _wantThumb('${h.id}|${d.id}', d)))
            client.thumb(h.id, d.id).then((data) {
              if (data == null || !mounted) return;
              _thumbGot['${h.id}|${d.id}'] = DateTime.now();
              setState(() => _thumbs['${h.id}|${d.id}'] = base64Decode(data));
            }).catchError((_) {}), // 抓不到縮圖就留空白
    ]);
  }

  /// 已經在播即時畫面的不用再截圖；電腦螢幕 15 秒更新一次
  bool _wantThumb(String key, EmuDevice d) {
    if (!_thumbs.containsKey(key)) return true;
    if (_live[key]?.playing == true) return false;
    final got = _thumbGot[key];
    return d.product != 'desktop' || got == null || DateTime.now().difference(got) > const Duration(seconds: 14);
  }

  /// 開著的模擬器（不含電腦螢幕、好友的）取清單最上面幾台播即時畫面
  void _syncLive(bool on) {
    final ep = store.member;
    final want = <String, (EmuHost, EmuDevice)>{};
    if (on && ep != null) {
      for (final h in _hosts) {
        if (h.friend || !h.live || (_hostFilter != null && h.id != _hostFilter)) continue;
        for (final d in h.devices) {
          if (want.length >= _liveMax) break;
          if (d.online && d.product != 'desktop' && _kindOk(d)) want['${h.id}|${d.id}'] = (h, d);
        }
      }
    }
    for (final k in _live.keys.toList()) {
      if (!want.containsKey(k) || _live[k]!.closed) _live.remove(k)?.close();
    }
    want.forEach((k, v) {
      if (_live.containsKey(k)) return;
      final l = LiveThumb(ep!, v.$1.id, v.$2.id, () => mounted ? setState(() {}) : null);
      _live[k] = l;
      l.start();
    });
  }

  void _stopLive() {
    for (final l in _live.values) {
      l.close();
    }
    _live.clear();
  }

  /// 抓縮圖用的連線：一直開著重複用（每 3 秒重連一次太慢）
  AgentClient? _thumbClient;

  Future<void> _refreshThumbs() async {
    final ep = store.member;
    if (ep == null || _thumbsBusy || !_hosts.any((h) => h.devices.any((d) => d.online))) return;
    _thumbsBusy = true;
    try {
      var client = _thumbClient;
      if (client == null || !client.isOpen) {
        client?.close();
        client = AgentClient(ep);
        _thumbClient = client;
        await client.connect();
      }
      await _loadThumbs(client, _hosts);
    } catch (_) {
      _thumbClient?.close();
      _thumbClient = null;
    } finally {
      _thumbsBusy = false;
    }
  }

  void _snack(String text) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));

  // ---------- 綁定與分享 ----------
  Future<void> _scan() async {
    final link = await Navigator.of(context).push<EmuLink>(MaterialPageRoute(builder: (_) => const ScanPage()));
    if (link != null) await _handleLink(link);
  }

  Future<void> _handleLink(EmuLink link) async {
    _showBusy();
    try {
      switch (link) {
        case PairLink(:final hosts, :final port, :final code, :final npubs):
          final r = await AgentClient.pair(hosts, port, code, Platform.isIOS ? 'iPhone' : 'Android 手機', nostr: npubs);
          await store.saveMember(r.endpoint, r.groupName);
          await Native.alertsRestart(); // 換了群組，掛機通知要重新訂閱
          _snack('已綁定群組「${r.groupName}」');
        case FriendLink(:final raw, :final name):
          if (store.member == null) throw '要先綁定自己的電腦，才能加好友';
          final client = AgentClient(store.member!);
          try {
            await client.connect();
            final r = await client.request({'type': 'friendAdd', 'code': raw}, 'friend-ok', timeout: const Duration(seconds: 45));
            final st = (r['friend'] as Map?)?['status'];
            _snack(st == 'friend' ? '已和「$name」成為好友' : '已送出好友邀請給「$name」，對方接受後就能互相分享');
          } finally {
            client.close();
          }
        case GuestLink(:final hosts, :final port, :final token, :final npubs):
          final ep = Endpoint(addresses: hosts, port: port, guest: token, nostr: npubs);
          final client = AgentClient(ep);
          try {
            await client.connect();
            final g = client.hello['guest'] as Map<String, dynamic>;
            store.guests.removeWhere((x) => x.endpoint.guest == token);
            store.guests.add(SavedGuest(
              endpoint: ep,
              deviceId: g['device'] as String,
              deviceName: g['deviceName'] as String? ?? '模擬器',
              mode: g['mode'] as String? ?? 'view',
              hostName: client.hello['name'] as String? ?? '',
            ));
            await store.saveGuests();
            _snack('已加入朋友分享的「${g['deviceName']}」');
          } finally {
            client.close();
          }
      }
    } catch (e) {
      _snack('失敗：$e');
    } finally {
      if (mounted) Navigator.of(context).pop();
    }
    if (mounted) setState(() {});
    _load();
  }

  void _showBusy() {
    showDialog(
      context: context,
      barrierDismissible: false,
      builder: (_) => const AlertDialog(content: Row(children: [CircularProgressIndicator(), SizedBox(width: 20), Text('連線中…')])),
    );
  }

  Future<void> _manualPair() async {
    final addr = TextEditingController();
    final code = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('輸入配對碼'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const Text('在電腦的 Easy2Link 控制台按「綁定手機／新電腦」，會顯示位址和 6 位數配對碼。'),
            const SizedBox(height: 12),
            TextField(controller: addr, keyboardType: TextInputType.url, decoration: const InputDecoration(labelText: '電腦位址', hintText: '192.168.1.20')),
            const SizedBox(height: 12),
            TextField(controller: code, keyboardType: TextInputType.number, maxLength: 6, decoration: const InputDecoration(labelText: '配對碼')),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('綁定')),
        ],
      ),
    );
    if (ok != true) return;
    final a = addr.text.trim().split(':');
    if (a.first.isEmpty || code.text.trim().length != 6) {
      _snack('請輸入位址和 6 位數配對碼');
      return;
    }
    await _handleLink(PairLink([a.first], a.length > 1 ? int.tryParse(a[1]) ?? 8780 : 8780, code.text.trim()));
  }

  Future<bool> _confirm(String title, String body, String ok) async =>
      await showDialog<bool>(
        context: context,
        builder: (c) => AlertDialog(
          title: Text(title),
          content: Text(body),
          actions: [
            TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.pop(c, true), child: Text(ok)),
          ],
        ),
      ) ==
      true;

  Future<void> _unbind() async {
    if (!await _confirm('解除綁定？', '這支手機會看不到群組「${store.groupName}」的模擬器，之後要重新掃描 QR Code 才能使用。', '解除綁定')) return;
    await store.saveMember(null, '');
    await Native.alertsStop();
    setState(() {
      _unread = 0;
      _update = null;
      _hosts = [];
      _error = null;
      _thumbs.clear();
    });
  }

  Future<void> _removeGuest(SavedGuest g) async {
    if (!await _confirm('移除「${g.deviceName}」？', '從清單移除朋友分享的這個模擬器。', '移除')) return;
    store.guests.remove(g);
    await store.saveGuests();
    setState(() {});
  }

  // ---------- 開關與觀看 ----------
  Future<void> _power(EmuHost h, EmuDevice d, bool on, {bool restart = false}) async {
    if (restart) {
      if (!await _confirm('重新啟動「${d.name}」？', '重新啟動一次之後就能遠端觀看（Easy2Link 已自動打開這個模擬器的 ADB）。正在進行的遊戲會中斷。', '重新啟動')) return;
    } else if (!on) {
      if (!await _confirm('關閉「${d.name}」？', '模擬器會被關掉，正在進行的遊戲也會中斷。', '關閉')) return;
    }
    final key = '${h.id}/${d.id}';
    setState(() => _busy.add(key));
    final client = AgentClient(store.member!);
    try {
      await client.connect();
      await client.setPower(h.id, d.id, on, restart: restart);
      if (on) await Future.delayed(Duration(seconds: restart ? 20 : 8));
    } catch (e) {
      _snack('${restart ? '重新啟動' : on ? '啟動' : '關閉'}失敗：$e');
    } finally {
      client.close();
      if (mounted) setState(() => _busy.remove(key));
      _load();
    }
  }

  Future<void> _open(Endpoint ep, String hostId, String deviceId, String name, {String hostName = '', bool switchable = false, String desktopName = '電腦螢幕'}) async {
    _stopLive(); // 開始觀看：先關掉主頁的即時縮圖
    await Navigator.of(context).push(MaterialPageRoute(
      builder: (_) => ViewerPage(
          endpoint: ep, hostId: hostId, deviceId: deviceId, deviceName: name, hostName: hostName, switchable: switchable, desktopName: desktopName),
    ));
    // 連線時可能學到新的位址順序或網路身分，存起來
    if (store.member != null) await store.saveMember(store.member, store.groupName);
    await store.saveGuests();
    _refreshThumbs();
  }

  Future<void> _openGuest(SavedGuest g) async {
    // 訪客的 hostId 就是那台電腦自己，伺服器會當成本機處理
    await _open(g.endpoint, '', g.deviceId, g.deviceName, hostName: g.hostName);
  }

  /// 電腦螢幕：選要看的螢幕（有好幾個時）或個別視窗。
  Future<void> _desktopMenu(EmuHost h, EmuDevice d) async {
    final client = AgentClient(store.member!);
    (String, String)? pick;
    try {
      await client.connect();
      if (!mounted) return;
      pick = await pickDesktopTarget(context, client, hostId: h.id, hostName: h.name, desktopName: d.name);
    } catch (e) {
      _snack('讀取視窗失敗：$e');
      return;
    } finally {
      client.close();
    }
    if (pick != null) _open(store.member!, h.id, pick.$1, pick.$2, hostName: h.name, switchable: true, desktopName: d.name);
  }

  /// 點電腦螢幕：打開這台電腦上次看的螢幕或視窗（視窗關掉了會自動改看整個螢幕）。
  /// 有好幾個螢幕時每個螢幕一張卡片：點哪張就看哪個。
  Future<void> _openDesktop(EmuHost h, EmuDevice d) async {
    if (h.devices.where((x) => x.isScreen).length > 1) {
      return _open(store.member!, h.id, d.id, d.name, hostName: h.name, switchable: true);
    }
    var id = d.id, name = d.name;
    try {
      final last = jsonDecode(await Prefs.get('lastDesk.${h.id}') ?? '') as List;
      if (isDesktopLikeId(last[0] as String) && !(last[0] as String).startsWith('app:')) {
        id = last[0] as String;
        name = last[1] as String;
      }
    } catch (_) {}
    if (!mounted) return;
    _open(store.member!, h.id, id, name, hostName: h.name, switchable: true, desktopName: d.name);
  }

  Future<void> _deviceMenu(EmuHost h, EmuDevice d) async {
    if (h.friend) return;
    final p = Palette.of(context);
    final v = await showModalBottomSheet<String>(
      context: context,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(
            title: Text(d.name, style: const TextStyle(fontWeight: FontWeight.w700)),
            subtitle: Text('${h.name} · ${prettyProduct(d.product)}'),
          ),
          if (d.online) ListTile(leading: const Icon(Icons.play_arrow_outlined), title: const Text('觀看'), onTap: () => Navigator.pop(c, 'watch')),
          if (d.online) ListTile(leading: const Icon(Icons.sports_esports_outlined), title: const Text('啟動遊戲'), onTap: () => Navigator.pop(c, 'game')),
          ListTile(leading: const Icon(Icons.notifications_active_outlined), title: const Text('掛機監控…'), onTap: () => Navigator.pop(c, 'monitor')),
          if (d.online) ListTile(leading: const Icon(Icons.add_photo_alternate_outlined), title: const Text('存成範例畫面…'), onTap: () => Navigator.pop(c, 'sample')),
          if (!d.poweredOn) ListTile(leading: const Icon(Icons.power_settings_new), title: const Text('開機'), onTap: () => Navigator.pop(c, 'on')),
          if (d.poweredOn) ListTile(leading: const Icon(Icons.restart_alt), title: const Text('重新啟動'), onTap: () => Navigator.pop(c, 'restart')),
          if (d.poweredOn)
            ListTile(
              leading: Icon(Icons.power_settings_new, color: Theme.of(c).colorScheme.error),
              title: Text('關閉', style: TextStyle(color: Theme.of(c).colorScheme.error)),
              onTap: () => Navigator.pop(c, 'off'),
            ),
          SizedBox(height: 8, child: ColoredBox(color: p.bg)),
        ]),
      ),
    );
    switch (v) {
      case 'watch':
        _open(store.member!, h.id, d.id, d.name, hostName: h.name);
      case 'on':
        _power(h, d, true);
      case 'restart':
        _power(h, d, true, restart: true);
      case 'off':
        _power(h, d, false);
      case 'monitor':
        if (mounted) showMonitorDialog(context, h, d);
      case 'sample':
        if (mounted) showSampleDialog(context, h, d);
      case 'game':
        _launchGame(h, d);
    }
  }

  Future<void> _launchGame(EmuHost h, EmuDevice d) async {
    final client = AgentClient(store.member!);
    try {
      await client.connect();
      await client.launchGame(h.id, d.id);
      _snack('已在「${d.name}」啟動遊戲');
    } catch (e) {
      _snack('啟動遊戲失敗：$e');
    } finally {
      client.close();
    }
  }

  // ---------- 畫面 ----------
  Widget _thumbBox(String key, Palette p, {bool big = false}) {
    final t = _thumbs[key];
    final box = Stack(fit: StackFit.expand, children: [
          t != null
              ? Image.memory(t, fit: BoxFit.cover, gaplessPlayback: true)
              : ColoredBox(color: p.thumb, child: Icon(Icons.image_outlined, color: p.text3, size: 20)),
          if (_live[key]?.playing == true)
            RTCVideoView(_live[key]!.renderer, objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitCover),
        ]);
    return ClipRRect(
      borderRadius: BorderRadius.circular(big ? 12 : 8),
      child: big ? AspectRatio(aspectRatio: 16 / 9, child: box) : SizedBox(width: 112, height: 63, child: box),
    );
  }

  Widget _liveTile(EmuHost h, EmuDevice d, Palette p) {
    final sub = h.friend
        ? '${h.friendName ?? h.name} 分享 · ${d.mode == 'control' ? '可以操作' : '只能觀看'}'
        : d.product == 'desktop' && d.note == null
            ? h.name
            : '${h.name} · ${d.note ?? prettyProduct(d.product)}';
    void onTap() => !h.friend && d.isScreen ? _openDesktop(h, d) : _open(store.member!, h.id, d.id, d.name, hostName: h.name);
    final onLong = d.product == 'desktop' ? (h.friend || !d.isScreen ? null : () => _desktopMenu(h, d)) : () => _deviceMenu(h, d);
    // 長按也可以，但看得到的按鈕比較容易發現
    final more = onLong == null
        ? Padding(padding: const EdgeInsets.symmetric(horizontal: 12), child: Icon(Icons.chevron_right, color: p.text3))
        : IconButton(onPressed: onLong, icon: Icon(Icons.more_vert, color: p.text2), tooltip: '更多');
    if (_big) {
      // 大預覽：滿版 16:9 畫面，名稱放在下面
      return InkWell(
        onTap: onTap,
        onLongPress: onLong,
        borderRadius: BorderRadius.circular(8),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            _thumbBox('${h.id}|${d.id}', p, big: true),
            const SizedBox(height: 8),
            Row(children: [
              Container(width: 6, height: 6, decoration: BoxDecoration(color: p.live, shape: BoxShape.circle)),
              const SizedBox(width: 8),
              Expanded(
                child: Text.rich(
                  TextSpan(children: [
                    TextSpan(text: d.name, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: p.text)),
                    TextSpan(text: '   $sub', style: TextStyle(fontSize: 12, color: p.text2)),
                  ]),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              more,
            ]),
          ]),
        ),
      );
    }
    return InkWell(
      onTap: onTap,
      onLongPress: onLong,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Row(children: [
          _thumbBox('${h.id}|${d.id}', p),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(d.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: p.text)),
              const SizedBox(height: 2),
              Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: p.text2)),
            ]),
          ),
          more,
        ]),
      ),
    );
  }

  Widget _offTile(EmuHost h, EmuDevice d, Palette p) {
    final busy = _busy.contains('${h.id}/${d.id}');
    String sub;
    Color subColor = p.text3;
    if (h.friend) {
      sub = '${h.friendName ?? h.name} 分享 · 沒開啟';
    } else if (d.needRestart) {
      sub = '要重新啟動一次才能連線';
      subColor = p.warn;
    } else if (d.starting) {
      sub = '${h.name} · 啟動中…';
    } else if (d.running) {
      sub = '${h.name} · 開機中…';
    } else {
      sub = '${h.name} · ${prettyProduct(d.product)}';
    }
    Widget? action;
    if (busy) {
      action = const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2));
    } else if (h.friend || (d.poweredOn && !d.needRestart)) {
      action = null;
    } else if (d.needRestart) {
      action = OutlinedButton(
        style: OutlinedButton.styleFrom(foregroundColor: p.warn),
        onPressed: () => _power(h, d, true, restart: true),
        child: const Text('重開'),
      );
    } else {
      action = OutlinedButton(onPressed: () => _power(h, d, true), child: const Text('開機'));
    }
    return InkWell(
      onLongPress: h.friend ? null : () => _deviceMenu(h, d),
      child: Container(
        constraints: const BoxConstraints(minHeight: 58),
        decoration: BoxDecoration(border: Border(bottom: BorderSide(color: p.line))),
        child: Row(children: [
          Expanded(
            child: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(d.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: p.text)),
              const SizedBox(height: 2),
              Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, color: subColor)),
            ]),
          ),
          if (action != null) action,
          if (!h.friend) IconButton(onPressed: () => _deviceMenu(h, d), icon: Icon(Icons.more_vert, color: p.text2), tooltip: '更多'),
        ]),
      ),
    );
  }

  Widget _sectionLabel(String text, int n, Palette p, {double top = 16}) => Padding(
        padding: EdgeInsets.fromLTRB(0, top, 0, 4),
        child: Text.rich(TextSpan(children: [
          TextSpan(text: '$text '),
          TextSpan(text: '$n', style: const TextStyle(fontFeatures: [FontFeature.tabularFigures()])),
        ])),
      ).withStyle(TextStyle(fontSize: 13, color: p.text2));

  /// 卡片種類（全部／模擬器／電腦螢幕）和預覽大小
  Widget _viewBar(Palette p) {
    Widget chip(String id, String label) {
      final sel = _kind == id;
      return Padding(
        padding: const EdgeInsets.only(right: 6),
        child: Material(
          color: sel ? p.accent.withValues(alpha: .14) : Colors.transparent,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6)),
          child: InkWell(
            borderRadius: BorderRadius.circular(6),
            onTap: () {
              setState(() => _kind = id);
              Prefs.set('home.kind', id);
            },
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
              child: Text(label, style: TextStyle(fontSize: 13, color: sel ? p.accent : p.text2, fontWeight: sel ? FontWeight.w600 : FontWeight.w400)),
            ),
          ),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 8, 6),
      child: Row(children: [
        chip('all', '全部'),
        chip('emu', '模擬器'),
        chip('desk', '電腦螢幕'),
        const Spacer(),
        IconButton(
          tooltip: _big ? '改成小預覽' : '改成大預覽',
          visualDensity: VisualDensity.compact,
          icon: Icon(_big ? Icons.view_list_outlined : Icons.view_agenda_outlined, color: p.text2),
          onPressed: () {
            setState(() => _big = !_big);
            Prefs.set('home.big', _big ? '1' : '0');
          },
        ),
      ]),
    );
  }

  Widget _hostChips(Palette p) {
    final all = _hosts.fold<int>(0, (n, h) => n + h.devices.length);
    final items = <(String?, String, int)>[
      (null, '所有電腦', all),
      for (final h in _hosts) (h.id, h.friend ? (h.friendName ?? h.name) : h.name, h.devices.length),
    ];
    return SizedBox(
      height: 48,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
        itemCount: items.length,
        separatorBuilder: (_, __) => const SizedBox(width: 8),
        itemBuilder: (_, i) {
          final (id, name, n) = items[i];
          final sel = _hostFilter == id;
          return Material(
            color: sel ? p.accent : p.bg,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(6), side: BorderSide(color: sel ? p.accent : p.control)),
            child: InkWell(
              borderRadius: BorderRadius.circular(6),
              onTap: () => setState(() {
                _hostFilter = id;
                _showAllOff = false;
              }),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12),
                child: Center(
                  child: Text.rich(
                    TextSpan(children: [
                      TextSpan(text: '$name  '),
                      TextSpan(text: '$n', style: TextStyle(color: sel ? Colors.white.withValues(alpha: .8) : p.text3)),
                    ]),
                    style: TextStyle(fontSize: 13, color: sel ? Colors.white : p.text),
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _header(Palette p) {
    final title = store.groupName.isEmpty ? 'Easy2Link' : store.groupName;
    final n = _hosts.where((h) => !h.friend).length;
    final (String, Color)? status = store.member == null
        ? null
        : _error != null
            ? ('連不到電腦', Theme.of(context).colorScheme.error)
            : _hosts.isEmpty
                ? ('連線中…', p.text2)
                : ('$n 台電腦，${_via == 'lan' ? '在家裡連線' : '在外面連線'}', p.text2);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 4, 10),
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 24, height: 1.25, fontWeight: FontWeight.w700, color: p.text)),
            if (status != null) Text(status.$1, style: TextStyle(fontSize: 13, color: status.$2)),
          ]),
        ),
        IconButton(onPressed: _scan, icon: const Icon(Icons.qr_code_scanner), tooltip: '掃描 QR Code', color: p.text),
      ]),
    );
  }

  Widget _welcome(Palette p) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          Container(
            width: 64,
            height: 64,
            decoration: BoxDecoration(color: p.accent, borderRadius: BorderRadius.circular(14)),
            child: const Icon(Icons.link, color: Colors.white, size: 36),
          ),
          const SizedBox(height: 20),
          Text('連到你的電腦', style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700, color: p.text)),
          const SizedBox(height: 12),
          Text(
            '在電腦的 Easy2Link 控制台按「綁定手機／新電腦」，再用這裡掃描畫面上的 QR Code。\n\n朋友給你的好友碼或分享 QR Code 也是用這裡掃描。',
            textAlign: TextAlign.center,
            style: TextStyle(color: p.text2, height: 1.5),
          ),
          const SizedBox(height: 24),
          FilledButton.icon(onPressed: _scan, icon: const Icon(Icons.qr_code_scanner), label: const Text('掃描 QR Code')),
          const SizedBox(height: 8),
          TextButton(onPressed: _manualPair, child: const Text('改用配對碼')),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (!_ready) return const Scaffold(body: Center(child: CircularProgressIndicator()));
    final p = Palette.of(context);
    return PopScope(
      // 在其他分頁按返回，先回到「裝置」
      canPop: _tab == 0,
      onPopInvokedWithResult: (did, _) {
        if (!did) _goTab(0);
      },
      child: Scaffold(
        body: SafeArea(
          child: IndexedStack(index: _tab, children: [
            _empty ? Column(children: [_header(p), Expanded(child: _welcome(p))]) : _devices(p),
            AlertsPage(active: _tab == 1, onOpenSettings: () => _goTab(2), onScan: _scan),
            SettingsPage(
              active: _tab == 2,
              hostCount: _hosts.where((h) => !h.friend).length,
              update: _update,
              updateProgress: _updateProgress,
              onScan: _scan,
              onPairCode: _manualPair,
              onUnbind: _unbind,
              onUpdateFound: (u) => setState(() => _update = u),
              onInstall: _installUpdate,
            ),
          ]),
        ),
        bottomNavigationBar: DecoratedBox(
          decoration: BoxDecoration(border: Border(top: BorderSide(color: p.line))),
          child: NavigationBar(
            selectedIndex: _tab,
            onDestinationSelected: _goTab,
            destinations: [
              const NavigationDestination(icon: Icon(Icons.devices_outlined), selectedIcon: Icon(Icons.devices), label: '裝置'),
              NavigationDestination(
                icon: Badge(isLabelVisible: _unread > 0, label: Text('$_unread'), child: const Icon(Icons.notifications_outlined)),
                selectedIcon: const Icon(Icons.notifications),
                label: '通知',
              ),
              NavigationDestination(
                icon: Badge(isLabelVisible: _update != null, child: const Icon(Icons.settings_outlined)),
                selectedIcon: const Icon(Icons.settings),
                label: '設定',
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 「裝置」分頁
  Widget _devices(Palette p) {
    final shown = _hostFilter == null ? _hosts : _hosts.where((h) => h.id == _hostFilter).toList();
    final live = [for (final h in shown) for (final d in h.devices) if (d.online && _kindOk(d)) (h, d)];
    final off = [for (final h in shown) for (final d in h.devices) if (!d.online && _kindOk(d)) (h, d)]..sort((a, b) {
        int rank(EmuDevice d) => d.needRestart ? 0 : d.poweredOn ? 1 : 2;
        return rank(a.$2).compareTo(rank(b.$2));
      });
    final offShown = _showAllOff || off.length <= 6 ? off : off.take(5).toList();

    final list = <Widget>[];
    if (store.member == null) {
      list.add(Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Row(children: [
          Expanded(child: Text('還沒有綁定自己的電腦', style: TextStyle(color: p.text2))),
          OutlinedButton(onPressed: _scan, child: const Text('掃描')),
        ]),
      ));
    }
    if (_update != null) {
      final u = _update!;
      list.add(Container(
        margin: const EdgeInsets.only(top: 12),
        padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
        decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(8), border: Border.all(color: p.accent)),
        child: Row(children: [
          Icon(Icons.system_update, color: p.accent, size: 20),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              _updateProgress != null
                  ? '下載新版 App ${u.versionName}… ${(_updateProgress! * 100).round()}%'
                  : u.lan
                      ? '有新版 App ${u.versionName}'
                      : '有新版 App ${u.versionName}，回到家裡 Wi-Fi 時可以更新',
              style: TextStyle(color: p.text),
            ),
          ),
          if (u.lan) FilledButton(onPressed: _updateProgress == null ? _installUpdate : null, child: const Text('更新')),
        ]),
      ));
    }
    if (_error != null) {
      list.add(Container(
        margin: const EdgeInsets.only(top: 12),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(color: p.surface, borderRadius: BorderRadius.circular(8), border: Border.all(color: p.line)),
        child: Row(children: [
          Icon(Icons.error_outline, color: Theme.of(context).colorScheme.error, size: 20),
          const SizedBox(width: 10),
          Expanded(child: Text(_error!, style: TextStyle(color: p.text))),
          TextButton(onPressed: _loading ? null : _load, child: const Text('重試')),
        ]),
      ));
    }
    for (final h in shown.where((h) => h.error != null)) {
      list.add(Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Text('${h.name}：${h.error}', style: TextStyle(fontSize: 12, color: Theme.of(context).colorScheme.error)),
      ));
    }
    if (store.member != null && _hosts.isNotEmpty) {
      list.add(_sectionLabel('可連線', live.length, p, top: 14));
      if (live.isEmpty) {
        list.add(Padding(
          padding: const EdgeInsets.symmetric(vertical: 10),
          child: Text(_kind == 'desk' ? '目前沒有可連線的電腦螢幕' : '目前沒有開著的模擬器', style: TextStyle(color: p.text3)),
        ));
      }
      list.addAll(live.map((x) => _liveTile(x.$1, x.$2, p)));
      if (off.isNotEmpty) {
        list.add(_sectionLabel('沒開機', off.length, p, top: 20));
        list.addAll(offShown.map((x) => _offTile(x.$1, x.$2, p)));
        if (offShown.length < off.length) {
          list.add(TextButton(onPressed: () => setState(() => _showAllOff = true), child: Text('顯示全部 ${off.length} 台')));
        }
      }
    }
    if (store.guests.isNotEmpty) {
      list.add(_sectionLabel('朋友分享給我', store.guests.length, p, top: 20));
      for (final g in store.guests) {
        list.add(InkWell(
          onTap: () => _openGuest(g),
          onLongPress: () => _removeGuest(g),
          child: Container(
            constraints: const BoxConstraints(minHeight: 58),
            decoration: BoxDecoration(border: Border(bottom: BorderSide(color: p.line))),
            child: Row(children: [
              Expanded(
                child: Column(mainAxisAlignment: MainAxisAlignment.center, crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(g.deviceName, style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: p.text)),
                  const SizedBox(height: 2),
                  Text('${g.hostName} · ${g.mode == 'control' ? '可以操作' : '只能觀看'}', style: TextStyle(fontSize: 12, color: p.text3)),
                ]),
              ),
              IconButton(icon: Icon(Icons.delete_outline, color: p.text3), tooltip: '移除', onPressed: () => _removeGuest(g)),
            ]),
          ),
        ));
      }
    }
    list.add(const SizedBox(height: 24));

    return Column(children: [
          _header(p),
          if (_hosts.length > 1) _hostChips(p),
          if (store.member != null && _hosts.isNotEmpty) _viewBar(p),
          Container(height: 1, color: p.line),
          SizedBox(height: 2, child: _loading ? const LinearProgressIndicator(minHeight: 2) : null),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _load,
              color: p.accent,
              child: ListView(physics: const AlwaysScrollableScrollPhysics(), padding: const EdgeInsets.symmetric(horizontal: 16), children: list),
            ),
          ),
        ]);
  }
}

extension on Widget {
  Widget withStyle(TextStyle s) => DefaultTextStyle.merge(style: s, child: this);
}
