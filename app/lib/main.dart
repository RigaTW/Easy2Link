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
import 'l10n.dart';
import 'live_thumb.dart';
import 'native.dart';
import 'prefs.dart';
import 'scan_page.dart';
import 'settings_page.dart';
import 'store.dart';
import 'theme.dart';
import 'viewer_page.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
  registerFontLicenses();
  await loadServerMessages();
  await store.loadLang();
  runApp(const Easy2LinkApp());
}

const _en = Locale('en');
const _zhTW = Locale.fromSubtags(languageCode: 'zh', scriptCode: 'Hant', countryCode: 'TW');

class Easy2LinkApp extends StatelessWidget {
  const Easy2LinkApp({super.key});

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Listenable.merge([store.theme, store.lang]),
      builder: (_, __) => MaterialApp(
        title: 'Easy2Link',
        debugShowCheckedModeBanner: false,
        // 設定裡選的語言；沒選就跟隨手機系統：中文（任何地區）用正體中文，其他語言用英文。系統內建的文字（授權頁、返回、複製貼上…）也一樣
        locale: switch (store.lang.value) { 'zh' => _zhTW, 'en' => _en, _ => null },
        supportedLocales: const [_en, _zhTW],
        localeListResolutionCallback: (ls, _) => (ls != null && ls.isNotEmpty && ls.first.languageCode == 'zh') ? _zhTW : _en,
        localizationsDelegates: GlobalMaterialLocalizations.delegates,
        theme: Palette.light.theme(Brightness.light),
        darkTheme: Palette.dark.theme(Brightness.dark),
        themeMode: switch (store.theme.value) { 'light' => ThemeMode.light, 'dark' => ThemeMode.dark, _ => ThemeMode.system },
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
  /// 比較新的手機 App：電腦上的、GitHub 上的
  AppUpdate? _pcUpdate, _ghUpdate;
  AppUpdate? get _update => AppUpdate.best(_pcUpdate, _ghUpdate);
  double? _updateProgress;
  DateTime? _ghCheckedAt;

  /// 到 GitHub 看有沒有新版 App：打開 App 時、之後每 6 小時最多一次（連不到就下次再看）
  Future<void> _checkGitHub() async {
    final last = _ghCheckedAt;
    if (last != null && DateTime.now().difference(last).inHours < 6) return;
    _ghCheckedAt = DateTime.now();
    try {
      final u = await AppUpdate.fromGitHub();
      if (mounted) setState(() => _ghUpdate = u);
    } catch (_) {
      _ghCheckedAt = null;
    }
  }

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
      _checkGitHub();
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
    if (_foreground && _ready) {
      _checkLaunchAlert();
      _checkGitHub();
    }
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
    if (!u.canDownload) {
      _snack(tr('現在連不到 GitHub，回到家裡的 Wi-Fi 再按一次', "Can't reach GitHub now. Press again on your home Wi-Fi"));
      return;
    }
    setState(() => _updateProgress = 0);
    try {
      final path = await u.download((v) {
        if (mounted) setState(() => _updateProgress = v);
      });
      final r = await Native.installApk(path);
      if (r == 'permission') _snack(tr('請允許 Easy2Link「安裝不明應用程式」，回來後再按一次更新', 'Allow Easy2Link to install unknown apps, then come back and press Update again'));
    } catch (e) {
      _snack(tr('更新失敗：$e', 'Update failed: $e'));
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
      if (mounted) setState(() => _pcUpdate = up);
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

  /// 掛機監控讀到的遊戲數值（主機|模擬器 → 監控設定與狀態），每 30 秒更新
  final Map<String, Map<String, dynamic>> _mon = {};
  DateTime _monAt = DateTime.fromMillisecondsSinceEpoch(0);

  Future<void> _loadGame(AgentClient client) async {
    if (DateTime.now().difference(_monAt).inSeconds < 30) return;
    _monAt = DateTime.now();
    for (final h in _hosts) {
      if (h.friend || !h.devices.any((d) => d.online)) continue;
      try {
        final items = await client.monitorGet(h.id);
        if (!mounted) return;
        setState(() => items.forEach((id, it) => _mon['${h.id}|$id'] = it));
      } catch (_) {}
    }
  }

  /// 卡片上的「Lv.87 · 56.90828% (+0.7200%/h)」（有開讀取才有）
  String _gameLine(String key) {
    final m = _mon[key];
    final g = m?['game'] as Map?;
    if (m == null || g == null) return '';
    final out = <String>[];
    if (m['stats'] == true && g['lv'] != null) out.add('Lv.${g['lv']}');
    if (m['stats'] == true && g['exp'] != null) {
      final r = g['rate'] as num?;
      out.add('${g['exp']}%${r != null ? ' (${r >= 0 ? '+' : ''}${r.toStringAsFixed(4)}%/h)' : ''}');
    }
    return out.join(' · ');
  }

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
      await _loadGame(client);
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
          final r = await AgentClient.pair(hosts, port, code, Platform.isIOS ? 'iPhone' : tr('Android 手機', 'Android phone'), nostr: npubs);
          await store.saveMember(r.endpoint, r.groupName);
          await Native.alertsRestart(); // 換了群組，掛機通知要重新訂閱
          _snack(tr('已綁定群組「${r.groupName}」', 'Paired with group "${trServer(r.groupName)}"'));
        case FriendLink(:final raw, :final name):
          if (store.member == null) throw tr('要先綁定自己的電腦，才能加好友', 'Pair your own computer first to add friends');
          final client = AgentClient(store.member!);
          try {
            await client.connect();
            final r = await client.request({'type': 'friendAdd', 'code': raw}, 'friend-ok', timeout: const Duration(seconds: 45));
            final st = (r['friend'] as Map?)?['status'];
            _snack(st == 'friend'
                ? tr('已和「$name」成為好友', 'You and "$name" are now friends')
                : tr('已送出好友邀請給「$name」，對方接受後就能互相分享', 'Friend invite sent to "$name". Once they accept, you can share with each other'));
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
              deviceName: g['deviceName'] as String? ?? tr('模擬器', 'Emulator'),
              mode: g['mode'] as String? ?? 'view',
              hostName: client.hello['name'] as String? ?? '',
            ));
            await store.saveGuests();
            _snack(tr('已加入朋友分享的「${g['deviceName']}」', 'Added "${trServer('${g['deviceName']}')}" shared by a friend'));
          } finally {
            client.close();
          }
      }
    } catch (e) {
      _snack(tr('失敗：$e', 'Failed: $e'));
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
      builder: (_) => AlertDialog(content: Row(children: [const CircularProgressIndicator(), const SizedBox(width: 20), Text(tr('連線中…', 'Connecting…'))])),
    );
  }

  Future<void> _manualPair() async {
    final addr = TextEditingController();
    final code = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(tr('輸入配對碼', 'Enter pairing code')),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(tr('在電腦的 Easy2Link 控制台按「綁定手機／新電腦」，會顯示位址和 6 位數配對碼。', 'In the Easy2Link console on your computer, press Pair a phone or new PC to see its address and 6-digit pairing code.')),
            const SizedBox(height: 12),
            TextField(controller: addr, keyboardType: TextInputType.url, decoration: InputDecoration(labelText: tr('電腦位址', 'Computer address'), hintText: '192.168.1.20')),
            const SizedBox(height: 12),
            TextField(controller: code, keyboardType: TextInputType.number, maxLength: 6, decoration: InputDecoration(labelText: tr('配對碼', 'Pairing code'))),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: Text(tr('取消', 'Cancel'))),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: Text(tr('綁定', 'Pair'))),
        ],
      ),
    );
    if (ok != true) return;
    final a = addr.text.trim().split(':');
    if (a.first.isEmpty || code.text.trim().length != 6) {
      _snack(tr('請輸入位址和 6 位數配對碼', 'Enter the address and the 6-digit pairing code'));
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
            TextButton(onPressed: () => Navigator.pop(c, false), child: Text(tr('取消', 'Cancel'))),
            FilledButton(onPressed: () => Navigator.pop(c, true), child: Text(ok)),
          ],
        ),
      ) ==
      true;

  Future<void> _unbind() async {
    if (!await _confirm(
      tr('解除綁定？', 'Unpair?'),
      tr('這支手機會看不到群組「${store.groupName}」的模擬器，之後要重新掃描 QR Code 才能使用。',
          'This phone will no longer see the emulators in group "${trServer(store.groupName)}". To use them again, scan the QR code again.'),
      tr('解除綁定', 'Unpair'),
    )) {
      return;
    }
    await store.saveMember(null, '');
    await Native.alertsStop();
    setState(() {
      _unread = 0;
      _pcUpdate = null;
      _hosts = [];
      _error = null;
      _thumbs.clear();
    });
  }

  Future<void> _removeGuest(SavedGuest g) async {
    if (!await _confirm(tr('移除「${g.deviceName}」？', 'Remove "${trServer(g.deviceName)}"?'), tr('從清單移除朋友分享的這個模擬器。', 'Remove this emulator your friend shared from the list.'), tr('移除', 'Remove'))) {
      return;
    }
    store.guests.remove(g);
    await store.saveGuests();
    setState(() {});
  }

  // ---------- 開關與觀看 ----------
  Future<void> _power(EmuHost h, EmuDevice d, bool on, {bool restart = false}) async {
    if (restart) {
      if (!await _confirm(
        tr('重新啟動「${d.name}」？', 'Restart "${d.name}"?'),
        tr('重新啟動一次之後就能遠端觀看（Easy2Link 已自動打開這個模擬器的 ADB）。正在進行的遊戲會中斷。',
            'After one restart you can watch it remotely (Easy2Link turned on ADB for this emulator). Any game in progress will be interrupted.'),
        tr('重新啟動', 'Restart'),
      )) {
        return;
      }
    } else if (!on) {
      if (!await _confirm(tr('關閉「${d.name}」？', 'Shut down "${d.name}"?'), tr('模擬器會被關掉，正在進行的遊戲也會中斷。', 'The emulator will shut down and any game in progress will be interrupted.'), tr('關閉', 'Shut down'))) {
        return;
      }
    }
    final key = '${h.id}/${d.id}';
    setState(() => _busy.add(key));
    final client = AgentClient(store.member!);
    try {
      await client.connect();
      await client.setPower(h.id, d.id, on, restart: restart);
      if (on) await Future.delayed(Duration(seconds: restart ? 20 : 8));
    } catch (e) {
      _snack(tr('${restart ? '重新啟動' : on ? '啟動' : '關閉'}失敗：$e', "Couldn't ${restart ? 'restart' : on ? 'start' : 'shut down'}: $e"));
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
      _snack(tr('讀取視窗失敗：$e', "Couldn't load windows: $e"));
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
          if (d.online) ListTile(leading: const Icon(Icons.play_arrow_outlined), title: Text(tr('觀看', 'Watch')), onTap: () => Navigator.pop(c, 'watch')),
          if (d.online) ListTile(leading: const Icon(Icons.sports_esports_outlined), title: Text(tr('啟動遊戲', 'Launch game')), onTap: () => Navigator.pop(c, 'game')),
          ListTile(leading: const Icon(Icons.notifications_active_outlined), title: Text(tr('掛機監控…', 'Idle monitoring…')), onTap: () => Navigator.pop(c, 'monitor')),
          if (d.online) ListTile(leading: const Icon(Icons.add_photo_alternate_outlined), title: Text(tr('存成範例畫面…', 'Save as a sample…')), onTap: () => Navigator.pop(c, 'sample')),
          if (!d.poweredOn) ListTile(leading: const Icon(Icons.power_settings_new), title: Text(tr('開機', 'Start')), onTap: () => Navigator.pop(c, 'on')),
          if (d.poweredOn) ListTile(leading: const Icon(Icons.restart_alt), title: Text(tr('重新啟動', 'Restart')), onTap: () => Navigator.pop(c, 'restart')),
          if (d.poweredOn)
            ListTile(
              leading: Icon(Icons.power_settings_new, color: Theme.of(c).colorScheme.error),
              title: Text(tr('關閉', 'Shut down'), style: TextStyle(color: Theme.of(c).colorScheme.error)),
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
      _snack(tr('已在「${d.name}」啟動遊戲', 'Launched the game on "${d.name}"'));
    } catch (e) {
      _snack(tr('啟動遊戲失敗：$e', "Couldn't launch the game: $e"));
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
        ? tr('${h.friendName ?? h.name} 分享 · ${d.mode == 'control' ? '可以操作' : '只能觀看'}',
            'Shared by ${h.friendName ?? h.name} · ${d.mode == 'control' ? 'can control' : 'view only'}')
        : d.product == 'desktop' && d.note == null
            ? h.name
            : '${h.name} · ${d.note ?? prettyProduct(d.product)}';
    final game = h.friend ? '' : _gameLine('${h.id}|${d.id}');
    void onTap() => !h.friend && d.isScreen ? _openDesktop(h, d) : _open(store.member!, h.id, d.id, d.name, hostName: h.name);
    final onLong = d.product == 'desktop' ? (h.friend || !d.isScreen ? null : () => _desktopMenu(h, d)) : () => _deviceMenu(h, d);
    // 長按也可以，但看得到的按鈕比較容易發現
    final more = onLong == null
        ? Padding(padding: const EdgeInsets.symmetric(horizontal: 12), child: Icon(Icons.chevron_right, color: p.text3))
        : IconButton(onPressed: onLong, icon: Icon(Icons.more_vert, color: p.text2), tooltip: tr('更多', 'More'));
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
                    TextSpan(text: '   ${game.isEmpty ? sub : game}', style: TextStyle(fontSize: 12, color: game.isEmpty ? p.text2 : p.live)),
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
              if (game.isNotEmpty) Text(game, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: p.live)),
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
      sub = tr('${h.friendName ?? h.name} 分享 · 沒開啟', 'Shared by ${h.friendName ?? h.name} · off');
    } else if (d.needRestart) {
      sub = tr('要重新啟動一次才能連線', 'Restart it once to connect');
      subColor = p.warn;
    } else if (d.starting) {
      sub = tr('${h.name} · 啟動中…', '${h.name} · Starting…');
    } else if (d.running) {
      sub = tr('${h.name} · 開機中…', '${h.name} · Booting…');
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
        child: Text(tr('重開', 'Restart')),
      );
    } else {
      action = OutlinedButton(onPressed: () => _power(h, d, true), child: Text(tr('開機', 'Start')));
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
          if (!h.friend) IconButton(onPressed: () => _deviceMenu(h, d), icon: Icon(Icons.more_vert, color: p.text2), tooltip: tr('更多', 'More')),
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
        chip('all', tr('全部', 'All')),
        chip('emu', tr('模擬器', 'Emulators')),
        chip('desk', tr('電腦螢幕', 'Computer screens')),
        const Spacer(),
        IconButton(
          tooltip: _big ? tr('改成小預覽', 'Small previews') : tr('改成大預覽', 'Large previews'),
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
      (null, tr('所有電腦', 'All computers'), all),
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
    final title = store.groupName.isEmpty ? 'Easy2Link' : trServer(store.groupName);
    final n = _hosts.where((h) => !h.friend).length;
    final (String, Color)? status = store.member == null
        ? null
        : _error != null
            ? (tr('連不到電腦', "Can't reach your computers"), Theme.of(context).colorScheme.error)
            : _hosts.isEmpty
                ? (tr('連線中…', 'Connecting…'), p.text2)
                : (
                    tr('$n 台電腦，${_via == 'lan' ? '在家裡連線' : '在外面連線'}',
                        '${n == 1 ? '1 computer' : '$n computers'}, ${_via == 'lan' ? 'on home network' : 'away from home'}'),
                    p.text2);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 4, 10),
      child: Row(children: [
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(title, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 24, height: 1.25, fontWeight: FontWeight.w700, color: p.text)),
            if (status != null) Text(status.$1, style: TextStyle(fontSize: 13, color: status.$2)),
          ]),
        ),
        IconButton(onPressed: _scan, icon: const Icon(Icons.qr_code_scanner), tooltip: tr('掃描 QR Code', 'Scan QR code'), color: p.text),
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
          Text(tr('連到你的電腦', 'Connect to your computer'), style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700, color: p.text)),
          const SizedBox(height: 12),
          Text(
            tr('在電腦的 Easy2Link 控制台按「綁定手機／新電腦」，再用這裡掃描畫面上的 QR Code。\n\n朋友給你的好友碼或分享 QR Code 也是用這裡掃描。',
                'In the Easy2Link console on your computer, press Pair a phone or new PC, then scan the QR code on screen from here.\n\nScan friend codes and share QR codes from friends here too.'),
            textAlign: TextAlign.center,
            style: TextStyle(color: p.text2, height: 1.5),
          ),
          const SizedBox(height: 24),
          FilledButton.icon(onPressed: _scan, icon: const Icon(Icons.qr_code_scanner), label: Text(tr('掃描 QR Code', 'Scan QR code'))),
          const SizedBox(height: 8),
          TextButton(onPressed: _manualPair, child: Text(tr('改用配對碼', 'Use a pairing code'))),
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
              onUpdateFound: (pc, gh) => setState(() {
                _pcUpdate = pc;
                _ghUpdate = gh;
              }),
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
              NavigationDestination(icon: const Icon(Icons.devices_outlined), selectedIcon: const Icon(Icons.devices), label: tr('裝置', 'Devices')),
              NavigationDestination(
                icon: Badge(isLabelVisible: _unread > 0, label: Text('$_unread'), child: const Icon(Icons.notifications_outlined)),
                selectedIcon: const Icon(Icons.notifications),
                label: tr('通知', 'Notifications'),
              ),
              NavigationDestination(
                icon: Badge(isLabelVisible: _update != null, child: const Icon(Icons.settings_outlined)),
                selectedIcon: const Icon(Icons.settings),
                label: tr('設定', 'Settings'),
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
          Expanded(child: Text(tr('還沒有綁定自己的電腦', "Your own computer isn't paired yet"), style: TextStyle(color: p.text2))),
          OutlinedButton(onPressed: _scan, child: Text(tr('掃描', 'Scan'))),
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
                  ? tr('下載新版 App ${u.versionName}… ${(_updateProgress! * 100).round()}%', 'Downloading app ${u.versionName}… ${(_updateProgress! * 100).round()}%')
                  : u.canDownload
                      ? tr('有新版 App ${u.versionName}', 'App ${u.versionName} is available')
                      : tr('有新版 App ${u.versionName}，回到家裡 Wi-Fi 時可以更新', 'App ${u.versionName} is available. Update it on your home Wi-Fi'),
              style: TextStyle(color: p.text),
            ),
          ),
          if (u.canDownload) FilledButton(onPressed: _updateProgress == null ? _installUpdate : null, child: Text(tr('更新', 'Update'))),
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
          TextButton(onPressed: _loading ? null : _load, child: Text(tr('重試', 'Retry'))),
        ]),
      ));
    }
    for (final h in shown.where((h) => h.error != null)) {
      list.add(Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Text(tr('${h.name}：${h.error}', '${h.name}: ${h.error}'), style: TextStyle(fontSize: 12, color: Theme.of(context).colorScheme.error)),
      ));
    }
    if (store.member != null && _hosts.isNotEmpty) {
      list.add(_sectionLabel(tr('可連線', 'Available'), live.length, p, top: 14));
      if (live.isEmpty) {
        list.add(Padding(
          padding: const EdgeInsets.symmetric(vertical: 10),
          child: Text(_kind == 'desk' ? tr('目前沒有可連線的電腦螢幕', 'No computer screens available') : tr('目前沒有開著的模擬器', 'No emulators are running'), style: TextStyle(color: p.text3)),
        ));
      }
      list.addAll(live.map((x) => _liveTile(x.$1, x.$2, p)));
      if (off.isNotEmpty) {
        list.add(_sectionLabel(tr('沒開機', 'Off'), off.length, p, top: 20));
        list.addAll(offShown.map((x) => _offTile(x.$1, x.$2, p)));
        if (offShown.length < off.length) {
          list.add(TextButton(onPressed: () => setState(() => _showAllOff = true), child: Text(tr('顯示全部 ${off.length} 台', 'Show all ${off.length}'))));
        }
      }
    }
    if (store.guests.isNotEmpty) {
      list.add(_sectionLabel(tr('朋友分享給我', 'Shared with me'), store.guests.length, p, top: 20));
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
                  Text(trServer(g.deviceName), style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: p.text)),
                  const SizedBox(height: 2),
                  Text(tr('${g.hostName} · ${g.mode == 'control' ? '可以操作' : '只能觀看'}', '${g.hostName} · ${g.mode == 'control' ? 'can control' : 'view only'}'), style: TextStyle(fontSize: 12, color: p.text3)),
                ]),
              ),
              IconButton(icon: Icon(Icons.delete_outline, color: p.text3), tooltip: tr('移除', 'Remove'), onPressed: () => _removeGuest(g)),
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
