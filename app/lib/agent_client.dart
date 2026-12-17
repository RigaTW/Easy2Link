import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'l10n.dart';
import 'p2pcrypto.dart';

/// 公共 Nostr 中繼站（與電腦端相同的預設清單）。只用來交換加密過的連線資訊。
const defaultRelays = [
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://nostr.mom',
  'wss://relay.snort.social',
  'wss://offchain.pub',
  'wss://relay.nostr.net',
  'wss://relay.damus.io',
];
const nostrKind = 25871;

class EmuDevice {
  EmuDevice({
    required this.id,
    required this.name,
    required this.product,
    required this.running,
    required this.starting,
    required this.online,
    this.mode,
    this.note,
    this.needRestart = false,
  });

  factory EmuDevice.fromJson(Map<String, dynamic> j) => EmuDevice(
        id: j['id'] as String,
        // 電腦送來的預設名稱（電腦螢幕、電腦螢幕 2、視窗…）要翻譯；使用者取的名稱不會符合對照表，維持原樣
        name: trServer(j['name'] as String? ?? ''),
        product: j['product'] as String? ?? '',
        running: j['running'] == true,
        starting: j['starting'] == true,
        online: j['online'] == true,
        mode: j['mode'] as String?,
        note: trServerOrNull(j['note'] as String?),
        needRestart: j['needRestart'] == true,
      );

  final String id;
  final String name;
  final String product;
  final bool running;
  final bool starting;
  final bool online;
  /// 朋友分享的模擬器才有：view＝只能觀看、control＝可以操作
  final String? mode;
  /// 有好幾個螢幕的電腦才有：「主螢幕，2560×1440」
  final String? note;
  /// 整個螢幕（主螢幕 desktop，或第幾個螢幕 desktop:編號）
  bool get isScreen => id == 'desktop' || id.startsWith('desktop:');
  /// 雷電的 ADB 剛被自動打開，要重新啟動一次才會生效
  final bool needRestart;

  bool get poweredOn => running || starting;

  String get statusText {
    if (online) return tr('可連線', 'Available');
    if (starting) return tr('啟動中', 'Starting');
    if (needRestart) return tr('已開啟 ADB，重新啟動一次就能連線', 'ADB is on. Restart once to connect');
    if (running) return tr('開機中…', 'Booting…');
    return tr('未啟動', 'Off');
  }
}

class EmuHost {
  EmuHost({required this.id, required this.name, required this.self, required this.devices, this.error, this.friend = false, this.friendName, this.live = false});

  factory EmuHost.fromJson(Map<String, dynamic> j) => EmuHost(
        id: j['id'] as String,
        name: trServer(j['name'] as String? ?? ''),
        self: j['self'] == true,
        error: trServerOrNull(j['error'] as String?),
        friend: j['friend'] != null,
        friendName: trServerOrNull((j['friend'] as Map?)?['name'] as String?),
        live: j['live'] == true,
        devices: ((j['devices'] as List?) ?? []).map((e) => EmuDevice.fromJson(e as Map<String, dynamic>)).toList(),
      );

  final String id;
  final String name;
  final bool self;
  final String? error;
  /// 朋友的電腦（經由自己的電腦轉接連線資訊；不能開關模擬器）
  final bool friend;
  /// 朋友的群組名稱（例如「小明家」）
  final String? friendName;
  final List<EmuDevice> devices;
  /// 這台電腦會做主頁的即時縮圖（0.9.42 以上）
  final bool live;
}

class AgentException implements Exception {
  AgentException(this.message, {this.unauthorized = false});
  final String message;
  final bool unauthorized;
  @override
  String toString() => message;
}

/// 連到某一台電腦的方式：
///  - 區網／Tailscale 位址（同時嘗試，最快的優先）
///  - 網路身分（Nostr 公鑰）：在外面時經由公共中繼站找到電腦，再點對點直連
/// 加上群組密鑰或分享代碼。
class Endpoint {
  Endpoint({required this.addresses, this.port = 8780, this.secret, this.guest, List<String>? nostr, List<String>? relays})
      : nostr = nostr ?? [],
        relays = relays ?? [];

  factory Endpoint.fromJson(Map<String, dynamic> j) => Endpoint(
        addresses: ((j['addresses'] as List?) ?? []).cast<String>(),
        port: (j['port'] as num?)?.toInt() ?? 8780,
        secret: j['secret'] as String?,
        guest: j['guest'] as String?,
        nostr: ((j['nostr'] as List?) ?? []).cast<String>(),
        relays: ((j['relays'] as List?) ?? []).cast<String>(),
      );

  List<String> addresses;
  int port;
  final String? secret;
  final String? guest;
  List<String> nostr;
  List<String> relays;

  String get sharedSecret => (secret != null && secret!.isNotEmpty) ? secret! : (guest ?? '');

  Map<String, dynamic> toJson() =>
      {'addresses': addresses, 'port': port, 'secret': secret, 'guest': guest, 'nostr': nostr, 'relays': relays};

  /// 電腦的 8780 被 Windows 保留時會改用後面的埠，記著的那個連不到就一起試。
  List<int> get ports => {port, 8780, 18780, 28780}.toList();

  Uri uri(String host, int port) {
    final q = <String, String>{};
    if (secret != null && secret!.isNotEmpty) q['token'] = secret!;
    if (guest != null && guest!.isNotEmpty) q['guest'] = guest!;
    return Uri(scheme: 'ws', host: host, port: port, path: '/ws', queryParameters: q.isEmpty ? null : q);
  }

  /// 電腦回覆的打招呼訊息裡有最新的網路身分與中繼站，記下來給下次在外面用。
  bool absorbHello(Map<String, dynamic> hello) {
    var changed = false;
    final n = ((hello['nostr'] as List?) ?? []).cast<String>();
    if (n.isNotEmpty) {
      final merged = <String>{...nostr.take(1), ...n, ...nostr}.toList();
      if (merged.join() != nostr.join()) {
        nostr = merged;
        changed = true;
      }
    }
    final r = ((hello['relays'] as List?) ?? []).cast<String>();
    if (r.isNotEmpty && r.join() != relays.join()) {
      relays = r;
      changed = true;
    }
    return changed;
  }
}

/// 與電腦端 Easy2Link 之間的連線：區網 WebSocket，或經由 Nostr 的加密訊息。
class AgentClient {
  AgentClient(this.endpoint);

  final Endpoint endpoint;
  WebSocket? _ws;
  _NostrLink? _nostr;
  Timer? _ping;
  Map<String, dynamic> hello = {};
  final _messages = StreamController<Map<String, dynamic>>.broadcast();

  Stream<Map<String, dynamic>> get messages => _messages.stream;
  bool get isOpen => _nostr != null ? _nostr!.isOpen : _ws?.readyState == WebSocket.open;
  String get role => hello['role'] as String? ?? 'none';

  /// 'lan'＝區網或 Tailscale 直接連到電腦；'nostr'＝在外面，經由公共中繼站交換連線資訊。
  String get via => _nostr != null ? 'nostr' : 'lan';

  Future<void> connect() async {
    AgentException? lastErr;
    if (endpoint.addresses.isNotEmpty) {
      try {
        await _connectLan();
        return;
      } on AgentException catch (e) {
        if (e.unauthorized) rethrow;
        lastErr = e;
      } catch (_) {}
    }
    if (endpoint.nostr.isNotEmpty && endpoint.sharedSecret.isNotEmpty) {
      for (final target in [...endpoint.nostr]) {
        try {
          await _connectNostr(target);
          endpoint.nostr = [target, ...endpoint.nostr.where((x) => x != target)];
          return;
        } on AgentException catch (e) {
          if (e.unauthorized) rethrow;
          lastErr = e;
        }
      }
      throw lastErr ?? AgentException(tr('連不到電腦：電腦可能沒開機，或電腦沒有網路', "Can't reach your computer: it may be off or offline"));
    }
    if (endpoint.sharedSecret.isEmpty) {
      throw AgentException(tr('連不到電腦。綁定時請讓手機和電腦連在同一個 Wi-Fi', "Can't reach the computer. To pair, put the phone and computer on the same Wi-Fi"));
    }
    throw lastErr ?? AgentException(tr('連不到電腦。請先在家裡的 Wi-Fi 連線一次，之後在外面就能直接連', "Can't reach your computer. Connect once on your home Wi-Fi, then it works away from home too"));
  }

  Future<void> _connectLan() async {
    final done = Completer<WebSocket>();
    final targets = [
      for (final host in endpoint.addresses)
        for (final port in endpoint.ports) (host, port)
    ];
    var left = targets.length;
    Object? err;
    for (final (host, port) in targets) {
      WebSocket.connect(endpoint.uri(host, port).toString()).timeout(const Duration(seconds: 3)).then((ws) {
        if (done.isCompleted) {
          ws.close();
          return;
        }
        endpoint.addresses = [host, ...endpoint.addresses.where((a) => a != host)];
        endpoint.port = port;
        done.complete(ws);
      }, onError: (Object e) {
        err = e;
        if (--left == 0 && !done.isCompleted) done.completeError(err!);
      });
    }
    final ws = await done.future;
    _ws = ws;
    ws.listen(
      (data) {
        try {
          _messages.add(jsonDecode(data as String) as Map<String, dynamic>);
        } catch (_) {}
      },
      onDone: () => _messages.add({'type': 'disconnected', 'code': ws.closeCode}),
      onError: (_) => _messages.add({'type': 'disconnected'}),
    );
    await _handshake(const Duration(seconds: 6));
  }

  Future<void> _connectNostr(String target) async {
    final link = _NostrLink(
      endpoint.relays.isNotEmpty ? endpoint.relays : defaultRelays,
      target,
      SharedKeys.derive(endpoint.sharedSecret),
      (m) => _messages.add(m),
      (code) => _messages.add({'type': 'disconnected', 'code': code}),
    );
    try {
      await link.start();
      _nostr = link;
      await _handshake(const Duration(seconds: 10));
    } catch (e) {
      link.close();
      _nostr = null;
      rethrow;
    }
    // 經由 Nostr 時電腦端看不到連線狀態，定期打招呼讓它知道手機還在
    _ping = Timer.periodic(const Duration(seconds: 25), (_) => send({'type': 'ping'}));
  }

  Future<void> _handshake(Duration timeout) async {
    final f = messages
        .firstWhere((m) => m['type'] == 'hello' || m['type'] == 'disconnected')
        .timeout(timeout, onTimeout: () => {'type': 'timeout'});
    send({'type': 'hello'});
    final first = await f;
    if (first['type'] == 'timeout') throw AgentException(tr('電腦沒有回應（可能沒開機或沒有網路）', "The computer isn't responding (it may be off or offline)"));
    if (first['type'] == 'disconnected') {
      final code = first['code'];
      if (code == 4001 || code == 4003) {
        throw AgentException(endpoint.guest != null
            ? tr('這個分享已經失效或被撤銷', 'This share has expired or was revoked')
            : tr('綁定已失效，請重新掃描 QR Code', 'This pairing is no longer valid. Scan the QR code again'), unauthorized: true);
      }
      throw AgentException(tr('連線被中斷', 'The connection was interrupted'));
    }
    hello = first;
    endpoint.absorbHello(hello);
  }

  void send(Map<String, dynamic> m) {
    if (_nostr != null) {
      _nostr!.send(m);
    } else if (_ws?.readyState == WebSocket.open) {
      _ws!.add(jsonEncode(m));
    }
  }

  Future<Map<String, dynamic>> request(Map<String, dynamic> m, String expect, {Duration? timeout}) async {
    final f = messages.firstWhere((r) =>
        r['type'] == expect || r['type'] == 'disconnected' || (r['type'] == 'error' && r['request'] == m['type']));
    send(m);
    final r = await f.timeout(timeout ?? const Duration(seconds: 40));
    if (r['type'] == 'error') throw AgentException(r['message'] is String ? trServer(r['message'] as String) : tr('錯誤', 'Error'));
    if (r['type'] == 'disconnected') throw AgentException(tr('連線中斷', 'Connection lost'));
    return r;
  }

  /// onPart：電腦一台一台回來時先回報（新版電腦才會送；舊版只有最後的完整清單）
  Future<List<EmuHost>> listHosts({void Function(List<EmuHost>)? onPart}) async {
    final sub = onPart == null
        ? null
        : messages.where((m) => m['type'] == 'hosts-part').listen((m) {
            onPart((m['hosts'] as List).map((e) => EmuHost.fromJson(e as Map<String, dynamic>)).toList());
          });
    final Map<String, dynamic> r;
    try {
      r = await request({'type': 'list'}, 'hosts', timeout: const Duration(seconds: 60));
    } finally {
      await sub?.cancel();
    }
    return (r['hosts'] as List).map((e) => EmuHost.fromJson(e as Map<String, dynamic>)).toList();
  }

  /// 模擬器目前畫面的小縮圖（base64 JPEG）。
  /// 好幾台同時要：用主機和模擬器配對回來的縮圖，不會貼錯張。
  Future<String?> thumb(String host, String device) async {
    final f = messages.firstWhere((r) =>
        (r['type'] == 'thumb' && r['device'] == device && r['host'] == host) ||
        r['type'] == 'disconnected' ||
        (r['type'] == 'error' && r['request'] == 'thumb'));
    send({'type': 'thumb', 'host': host, 'device': device});
    final r = await f.timeout(const Duration(seconds: 20));
    if (r['type'] != 'thumb') throw AgentException(r['message'] is String ? trServer(r['message'] as String) : tr('抓不到縮圖', "Couldn't get the thumbnail"));
    return r['data'] as String?;
  }

  Future<void> setPower(String host, String device, bool on, {bool restart = false}) async {
    await request({'type': 'power', 'host': host, 'device': device, 'on': on, if (restart) 'restart': true}, 'power-ok',
        timeout: const Duration(seconds: 90));
  }

  // ---------- 掛機監控 ----------
  /// 群組裡所有電腦的通知紀錄（舊的在前）。
  Future<List<Map<String, dynamic>>> alerts() async {
    final r = await request({'type': 'alerts', 'all': true}, 'alerts', timeout: const Duration(seconds: 30));
    return ((r['alerts'] as List?) ?? []).map((e) => (e as Map).cast<String, dynamic>()).toList();
  }

  /// 某台電腦上每個模擬器的監控設定與狀態（模擬器 id → 設定）。
  Future<Map<String, Map<String, dynamic>>> monitorGet(String host) async {
    final r = await request({'type': 'monitorGet', 'host': host}, 'monitor');
    return ((r['items'] as Map?) ?? {}).map((k, v) => MapEntry(k as String, (v as Map).cast<String, dynamic>()));
  }

  Future<Map<String, dynamic>> monitorSet(String host, String device, Map<String, dynamic> patch) async {
    final r = await request({'type': 'monitorSet', 'host': host, 'device': device, ...patch}, 'monitor-ok');
    return (r['item'] as Map).cast<String, dynamic>();
  }

  Future<void> launchGame(String host, String device) =>
      request({'type': 'launchGame', 'host': host, 'device': device}, 'launch-ok', timeout: const Duration(seconds: 40));

  /// 把模擬器目前的畫面存成範例（死亡／斷線／正常），回傳讀到的字與縮圖。
  Future<Map<String, dynamic>> sampleSave(String host, String device, String label) =>
      request({'type': 'sampleSave', 'host': host, 'device': device, 'label': label}, 'sample-ok', timeout: const Duration(seconds: 50));

  Future<void> alertTest() => request({'type': 'alertTest'}, 'alert-test-ok');

  /// 清除群組裡所有電腦的通知紀錄。
  Future<void> alertsClear() => request({'type': 'alertsClear', 'all': true}, 'alerts-cleared', timeout: const Duration(seconds: 30));

  Future<void> close() async {
    _ping?.cancel();
    _nostr?.close();
    _nostr = null;
    await _ws?.close();
    _ws = null;
  }

  /// 用配對碼綁定（手機要和電腦在同一個網路），成功後回傳群組的連線方式。
  static Future<({Endpoint endpoint, String groupName})> pair(
      List<String> addresses, int port, String code, String deviceName, {List<String> nostr = const []}) async {
    final client = AgentClient(Endpoint(addresses: addresses, port: port));
    try {
      await client.connect();
      final r = await client.request({'type': 'pair', 'code': code, 'kind': 'phone', 'name': deviceName}, 'paired');
      final group = r['group'] as Map<String, dynamic>;
      final fromHost = ((r['addresses'] as List?) ?? []).cast<String>();
      final merged = <String>{...client.endpoint.addresses.take(1), ...fromHost, ...addresses}.toList();
      return (
        endpoint: Endpoint(
          addresses: merged,
          port: (r['port'] as num?)?.toInt() ?? port,
          secret: group['secret'] as String,
          nostr: <String>{...((r['nostr'] as List?) ?? []).cast<String>(), ...nostr}.toList(),
          relays: ((r['relays'] as List?) ?? []).cast<String>(),
        ),
        groupName: group['name'] as String? ?? '',
      );
    } finally {
      client.close();
    }
  }
}

/// 經由公共 Nostr 中繼站，與一台電腦之間的加密訊息通道。
class _NostrLink {
  _NostrLink(this.relayUrls, this.target, this.keys, this.onMessage, this.onClosed);

  final List<String> relayUrls;
  final String target;
  final SharedKeys keys;
  final void Function(Map<String, dynamic>) onMessage;
  final void Function(int code) onClosed;

  final String _priv = newPrivateKey(); // 每次連線用一組新的臨時身分
  late final String _pub = publicKey(_priv);
  final String _sid = hexOf(randomBytes(8));
  final List<WebSocket> _socks = [];
  final Set<String> _seen = {};
  int _out = 0;
  int _in = 0;
  int _eose = 0;
  final Map<int, Map<String, dynamic>> _pending = {};
  Timer? _gap;
  bool isOpen = false;
  bool _closed = false;

  Future<void> start() async {
    final ready = Completer<void>();
    var left = relayUrls.length;
    void finishOne() {
      if (--left == 0 && !ready.isCompleted) {
        _socks.isEmpty ? ready.completeError(AgentException(tr('連不到公共中繼站，請確認手機有網路', "Can't reach the public relays. Check the phone's internet connection"))) : ready.complete();
      }
    }

    for (final url in relayUrls) {
      () async {
        try {
          final ws = await WebSocket.connect(url).timeout(const Duration(seconds: 6));
          if (_closed) {
            ws.close();
            return;
          }
          _socks.add(ws);
          ws.listen((d) => _onRelay(d, ready), onDone: () {
            _socks.remove(ws);
            if (_socks.isEmpty && isOpen) _close(1006);
          }, onError: (_) {});
          final since = DateTime.now().millisecondsSinceEpoch ~/ 1000 - 60;
          ws.add(jsonEncode([
            'REQ',
            'emu',
            {
              'kinds': [nostrKind],
              '#p': [_pub],
              'since': since,
            }
          ]));
        } catch (_) {}
        finishOne();
      }();
    }
    await ready.future.timeout(const Duration(seconds: 8), onTimeout: () {
      if (_socks.isEmpty) throw AgentException(tr('連不到公共中繼站，請確認手機有網路', "Can't reach the public relays. Check the phone's internet connection"));
    });
    isOpen = true;
  }

  void _onRelay(dynamic data, Completer<void> ready) {
    List msg;
    try {
      msg = jsonDecode(data as String) as List;
    } catch (_) {
      return;
    }
    if (msg.isEmpty) return;
    if (msg[0] == 'EOSE') {
      // 中繼站已經開始轉送給我們。等 3 個就緒（或第一個就緒後再等一下），
      // 讓請求能經由多個中繼站送出，避免剛好只送到電腦沒連上的那一個。
      if (++_eose >= 3 && !ready.isCompleted) ready.complete();
      if (_eose == 1) {
        Timer(const Duration(milliseconds: 1200), () {
          if (!ready.isCompleted) ready.complete();
        });
      }
      return;
    }
    if (msg[0] != 'EVENT' || msg.length < 3 || msg[2] is! Map) return;
    final ev = (msg[2] as Map).cast<String, dynamic>();
    final id = ev['id'] as String? ?? '';
    if (!_seen.add(id)) return;
    if (ev['pubkey'] != target) return;
    final tags = ((ev['tags'] as List?) ?? []).map((t) => (t as List).cast<String>()).toList();
    String? tag(String name) => tags.where((t) => t.length > 1 && t[0] == name).map((t) => t[1]).firstOrNull;
    if (tag('s') != _sid) return;
    if (tag('k') == '-') {
      int code = 4001;
      try {
        code = (jsonDecode(ev['content'] as String) as Map)['err'] as int? ?? 4001;
      } catch (_) {}
      _close(code);
      return;
    }
    final text = open(keys, ev['content'] as String? ?? '');
    if (text == null) return;
    final env = jsonDecode(text) as Map<String, dynamic>;
    if (env['to'] != _pub || env['from'] != target) return;
    _deliver(env['n'], (env['m'] as Map).cast<String, dynamic>());
  }

  /// 依序號交付，避免從不同中繼站收到時順序錯亂。
  void _deliver(dynamic n, Map<String, dynamic> m) {
    if (n is! int) {
      onMessage(m);
      return;
    }
    if (n < _in) return;
    _pending[n] = m;
    _flush();
    if (_pending.isNotEmpty && _gap == null) {
      _gap = Timer(const Duration(milliseconds: 1500), () {
        _gap = null;
        if (_pending.isEmpty) return;
        _in = _pending.keys.reduce((a, b) => a < b ? a : b);
        _flush();
      });
    }
  }

  void _flush() {
    while (_pending.containsKey(_in)) {
      onMessage(_pending.remove(_in)!);
      _in++;
    }
    if (_pending.isEmpty) {
      _gap?.cancel();
      _gap = null;
    }
  }

  void send(Map<String, dynamic> m) {
    if (_closed) return;
    final env = {'s': _sid, 'n': _out++, 'to': target, 'from': _pub, 't': DateTime.now().millisecondsSinceEpoch, 'm': m};
    final ev = signEvent(
      nostrKind,
      [
        ['p', target],
        ['k', keys.kid],
        ['s', _sid],
      ],
      seal(keys, jsonEncode(env)),
      _priv,
    );
    final text = jsonEncode(['EVENT', ev]);
    for (final ws in [..._socks]) {
      ws.add(text);
    }
  }

  void _close(int code) {
    if (_closed) return;
    final wasOpen = isOpen;
    close();
    if (wasOpen || code == 4001 || code == 4003) onClosed(code);
  }

  void close() {
    _closed = true;
    isOpen = false;
    _gap?.cancel();
    for (final ws in [..._socks]) {
      ws.close();
    }
    _socks.clear();
  }
}
