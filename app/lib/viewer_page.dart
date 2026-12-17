import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'agent_client.dart';
import 'desktop_picker.dart';
import 'l10n.dart';
import 'prefs.dart';
import 'store.dart';
import 'theme.dart';

Map<String, String> get qualityLabels => {'original': tr('原始', 'Original'), '1080': '1080p', '900': '900p', '720': '720p', '540': '540p'};
/// 1080p 以上電腦端固定每秒 24 格（模擬器軟體編碼的上限）
const qualityFpsCap = {'original': 24, '1080': 24};
/// 模擬器裡是軟體編碼，900p 以上做 60fps 會越來越延遲，只提供 30fps
const quality60 = {'720', '540'};

class ViewerPage extends StatefulWidget {
  const ViewerPage({
    super.key,
    required this.endpoint,
    required this.hostId,
    required this.deviceId,
    required this.deviceName,
    this.hostName = '',
    this.switchable = false,
    this.desktopName = '電腦螢幕',
  });

  final Endpoint endpoint;
  final String hostId;
  final String deviceId;
  final String deviceName;
  final String hostName;
  /// 可以在觀看時切換螢幕或視窗（自己群組的電腦螢幕）
  final bool switchable;
  /// 上次看的視窗已經關掉時，改看整個螢幕用的名稱
  final String desktopName;

  @override
  State<ViewerPage> createState() => _ViewerPageState();
}

class _ViewerPageState extends State<ViewerPage> {
  final _renderer = RTCVideoRenderer();
  late AgentClient _client = AgentClient(widget.endpoint);
  RTCPeerConnection? _pc;
  RTCDataChannel? _dc;
  StreamSubscription? _sub;
  String _status = tr('連線中…', 'Connecting…');
  int _videoW = 1280;
  int _videoH = 720;
  bool _hasVideo = false;
  bool _viewOnly = false;
  // 電腦螢幕（desktop、desktop:螢幕編號）或單一視窗（win:視窗代碼）：觸控＝滑鼠左鍵，另外有鍵盤和右鍵
  bool get _desktop => isDesktopLikeId(_deviceId);
  // 目前在看的（電腦螢幕可以在觀看時切換）
  late String _deviceId = widget.deviceId;
  late String _deviceName = widget.deviceName;
  // 電腦螢幕的兩指放大：畫面放大倍數與位移（像素）
  double _scale = 1;
  Offset _pan = Offset.zero;
  Size _size = Size.zero;
  bool _rightNext = false; // 下一次點擊當成滑鼠右鍵
  MediaStreamTrack? _audio; // 聲音（電腦，或 Android 11 以上的模擬器）
  bool _muted = false;
  String _path = ''; // 實際使用的連線路徑，例如「IPv6 直連」
  String _latency = '';
  Timer? _statsTimer;
  // 黑邊放不下控制項時，控制項會疊在畫面上：幾秒沒動就收起來，留一個小把手
  bool _chromeShown = true;
  Timer? _hideTimer;

  void _showChrome() {
    if (!mounted) return;
    setState(() => _chromeShown = true);
    _hideTimer?.cancel();
    _hideTimer = Timer(const Duration(seconds: 4), () {
      if (mounted) setState(() => _chromeShown = false);
    });
  }

  @override
  void initState() {
    super.initState();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.immersiveSticky);
    Prefs.keepScreenOn(true);
    Prefs.get('trackpad').then((v) {
      if (mounted && v == '1') setState(() => _trackpad = true);
    });
    _start();
  }

  Future<void> _start() async {
    try {
      await _renderer.initialize();
      await _connect();
    } catch (e) {
      if (mounted) setState(() => _status = '$e');
    }
  }

  Future<void> _connect() async {
    await _client.connect();
    if (!mounted) return _client.close();
    _sub = _client.messages.listen(_onMessage);
    _watch();
  }

  // ── 斷線自動重連（換 Wi-Fi／行動網路、電腦端重開時）──
  int _retries = 0;
  Timer? _retryTimer;
  Timer? _dropTimer;
  bool _everConnected = false;

  void _scheduleReconnect(String why) {
    if (!mounted || _retryTimer != null) return;
    _dropTimer?.cancel();
    if (_retries >= 20) {
      setState(() => _status = tr('$why，一直連不上，請離開再進來', "$why. Still can't connect. Leave and open it again"));
      return;
    }
    final wait = math.min(15, 1 << math.min(_retries, 4)); // 1、2、4、8、15 秒
    _retries++;
    setState(() {
      _status = tr('$why，$wait 秒後重新連線（第 $_retries 次）…', '$why. Reconnecting in $wait s (attempt $_retries)…');
      _hasVideo = false;
    });
    _retryTimer = Timer(Duration(seconds: wait), _reconnect);
  }

  Future<void> _reconnect() async {
    _retryTimer = null;
    if (!mounted) return;
    await _sub?.cancel();
    _sub = null;
    _client.close();
    final old = _pc;
    _pc = null;
    _dc = null;
    await old?.close();
    _client = AgentClient(widget.endpoint);
    if (mounted) setState(() => _status = tr('重新連線中…', 'Reconnecting…'));
    try {
      await _connect();
    } on AgentException catch (e) {
      if (e.unauthorized) {
        if (mounted) setState(() => _status = e.message);
      } else {
        _scheduleReconnect(tr('連不到電腦', "Can't reach the computer"));
      }
    } catch (_) {
      _scheduleReconnect(tr('連不到電腦', "Can't reach the computer"));
    }
  }

  void _watch() {
    setState(() {
      _status = tr('啟動畫面擷取（${qualityLabels[store.quality]} ${_desktop ? store.fps : qualityFpsCap[store.quality] ?? store.fps}fps）…',
          'Starting capture (${qualityLabels[store.quality]} ${_desktop ? store.fps : qualityFpsCap[store.quality] ?? store.fps}fps)…');
      _hasVideo = false;
    });
    _client.send({
      'type': 'watch',
      'host': widget.hostId,
      'device': _deviceId,
      'quality': store.quality,
      'fps': store.fps,
    });
    // 記住這台電腦上次看的螢幕或視窗，下次直接打開
    if (widget.switchable) Prefs.set('lastDesk.${widget.hostId}', jsonEncode([_deviceId, _deviceName]));
  }

  void _applyOrientation() {
    SystemChrome.setPreferredOrientations(_videoW >= _videoH
        ? [DeviceOrientation.landscapeLeft, DeviceOrientation.landscapeRight]
        : [DeviceOrientation.portraitUp]);
  }

  Future<void> _onMessage(Map<String, dynamic> m) async {
    if (!mounted) return;
    switch (m['type']) {
      case 'offer':
        _videoW = (m['width'] as num?)?.toInt() ?? _videoW;
        _videoH = (m['height'] as num?)?.toInt() ?? _videoH;
        _viewOnly = m['viewOnly'] == true;
        _applyOrientation();
        await _answer(m['sdp'] as String);
        break;
      case 'size':
        setState(() {
          _videoW = (m['width'] as num).toInt();
          _videoH = (m['height'] as num).toInt();
        });
        _applyOrientation();
        break;
      case 'error':
        // 切換清單之類的請求失敗由那個請求自己處理
        if (m['request'] != null && m['request'] != 'watch') break;
        if (widget.switchable && !_hasVideo && _deviceId != 'desktop') {
          // 上次看的視窗已經關掉了：改看整個螢幕
          setState(() {
            _deviceId = 'desktop';
            _deviceName = widget.desktopName;
            _resetZoom();
          });
          ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('原本的視窗已經關閉，改看整個螢幕', 'That window was closed. Showing the whole screen'))));
          _watch();
          break;
        }
        setState(() => _status = tr('錯誤：${m['message']}', 'Error: ${trServer('${m['message']}')}'));
        break;
      case 'closed':
        setState(() => _status = tr('串流已關閉', 'Stream closed'));
        break;
      case 'disconnected':
        if (m['code'] == 4003 || m['code'] == 4001) {
          setState(() => _status = tr('分享已被撤銷', 'The share was revoked'));
        } else {
          _scheduleReconnect(tr('與電腦的連線中斷', 'Lost the connection to the computer'));
        }
        break;
    }
  }

  Future<void> _answer(String sdp) async {
    await _pc?.close();
    _dc = null;
    final pc = await createPeerConnection({
      'sdpSemantics': 'unified-plan',
      // 只用 STUN 查自己的對外位址來打洞，不使用任何轉送伺服器
      'iceServers': [
        {'urls': 'stun:stun.l.google.com:19302'},
        {'urls': 'stun:stun.cloudflare.com:3478'},
      ],
    });
    _pc = pc;
    _lastStats = null;
    pc.onTrack = (e) {
      if (e.track.kind == 'audio') {
        _audio = e.track;
        e.track.enabled = !_muted;
        if (mounted) setState(() {});
        return;
      }
      if (e.track.kind != 'video') return;
      _renderer.srcObject = e.streams.isNotEmpty ? e.streams.first : null;
      if (mounted) setState(() => _hasVideo = true);
      _showChrome();
    };
    pc.onDataChannel = (dc) {
      _dc = dc;
      dc.onMessage = (msg) {
        try {
          final m = jsonDecode(msg.text) as Map<String, dynamic>;
          if (m['t'] == 'clip' && m['s'] is String) _gotClip(m['s'] as String);
          if (m['t'] == 'ime') _remoteIme(m['show'] == true);
        } catch (_) {}
      };
    };
    final gathered = Completer<void>();
    pc.onIceGatheringState = (s) {
      if (s == RTCIceGatheringState.RTCIceGatheringStateComplete && !gathered.isCompleted) gathered.complete();
    };
    pc.onConnectionState = (s) {
      if (!mounted || _pc != pc) return;
      setState(() => _status = switch (s) {
            RTCPeerConnectionState.RTCPeerConnectionStateConnected => '',
            RTCPeerConnectionState.RTCPeerConnectionStateConnecting => tr('建立直接連線…', 'Setting up a direct connection…'),
            RTCPeerConnectionState.RTCPeerConnectionStateFailed =>
              tr('無法直接連線：目前的網路不允許點對點連線。可以換成有 IPv6 的行動網路，或在電腦端「外面連線檢查」看建議',
                  "Can't connect directly: this network doesn't allow peer-to-peer connections. Try a mobile network with IPv6, or see Outside connection check in the console on your computer"),
            RTCPeerConnectionState.RTCPeerConnectionStateDisconnected => tr('連線中斷', 'Connection lost'),
            _ => _status,
          });
      if (s == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
        _everConnected = true;
        _retries = 0;
        _dropTimer?.cancel();
        Future.delayed(const Duration(milliseconds: 500), _detectPath);
        _statsTimer?.cancel();
        _statsTimer = Timer.periodic(const Duration(seconds: 2), (_) => _readLatency());
      } else if (_everConnected && s == RTCPeerConnectionState.RTCPeerConnectionStateFailed) {
        _scheduleReconnect(tr('直接連線中斷', 'Direct connection lost'));
      } else if (_everConnected && s == RTCPeerConnectionState.RTCPeerConnectionStateDisconnected) {
        // 短暫中斷常會自己恢復，等一下還沒恢復再重連
        _dropTimer?.cancel();
        _dropTimer = Timer(const Duration(seconds: 6), () {
          if (_pc == pc && pc.connectionState != RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
            _scheduleReconnect(tr('直接連線中斷', 'Direct connection lost'));
          }
        });
      }
    };
    await pc.setRemoteDescription(RTCSessionDescription(sdp, 'offer'));
    final answer = await pc.createAnswer({});
    await pc.setLocalDescription(answer);
    // 等收集完所有候選位址（含 IPv6 與 STUN 查到的對外位址）再一次送出，
    // 在外面時訊息要經過中繼站，一次送完比較快也比較可靠
    await gathered.future.timeout(const Duration(seconds: 3), onTimeout: () {});
    final local = await pc.getLocalDescription();
    _client.send({'type': 'answer', 'sdp': local?.sdp ?? answer.sdp});
  }

  /// 看實際選用的候選位址，顯示「區網直連／IPv6 直連／IPv4 打洞直連」。
  Future<void> _detectPath() async {
    final pc = _pc;
    if (pc == null) return;
    try {
      final stats = await pc.getStats();
      final byId = {for (final r in stats) r.id: r};
      final pair = stats.firstWhere(
        (r) => r.type == 'candidate-pair' && (r.values['selected'] == true || r.values['nominated'] == true) && r.values['state'] == 'succeeded',
        orElse: () => stats.firstWhere((r) => r.type == 'candidate-pair' && r.values['state'] == 'succeeded'),
      );
      final remote = byId[pair.values['remoteCandidateId']]?.values ?? {};
      final ip = (remote['ip'] ?? remote['address'] ?? '').toString();
      final type = (remote['candidateType'] ?? '').toString();
      final privateV4 = RegExp(r'^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)').hasMatch(ip);
      final tailscale = RegExp(r'^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.').hasMatch(ip);
      final path = ip.contains(':')
          ? tr('IPv6 直連', 'IPv6 direct')
          : privateV4
              ? tr('區網直連', 'LAN direct')
              : tailscale
                  ? 'Tailscale'
                  : type == 'host'
                      ? tr('IPv4 直連', 'IPv4 direct')
                      : tr('IPv4 打洞直連', 'IPv4 hole-punched direct');
      if (mounted) setState(() => _path = _client.via == 'nostr' ? tr('$path（在外面）', '$path (away)') : path);
      Future.delayed(const Duration(seconds: 6), () {
        if (mounted) setState(() => _path = '');
      });
    } catch (_) {}
  }

  /// 左上角顯示的延遲（WebRTC 量到的來回時間）
  Future<void> _readLatency() async {
    final pc = _pc;
    if (pc == null || !mounted) return;
    try {
      double? rtt;
      Map<dynamic, dynamic>? video;
      for (final r in await pc.getStats()) {
        if (r.type == 'candidate-pair' && r.values['nominated'] == true && r.values['currentRoundTripTime'] is num) {
          rtt = (r.values['currentRoundTripTime'] as num).toDouble();
        }
        if (r.type == 'inbound-rtp' && (r.values['kind'] ?? r.values['mediaType']) == 'video') video = r.values;
      }
      if (rtt != null && mounted) setState(() => _latency = '${(rtt! * 1000).round()} ms');
      if (video != null) _reportStats(video);
    } catch (_) {}
  }

  // 每 10 秒把收到的狀況（幀率、位元率、掉封包、凍結）回報給電腦，寫進 Easy2Link 的紀錄
  Map<String, num>? _lastStats;
  DateTime? _lastStatsAt;
  void _reportStats(Map<dynamic, dynamic> v) {
    num n(String k) => (v[k] is num) ? v[k] as num : 0;
    final now = DateTime.now();
    final cur = {
      'bytes': n('bytesReceived'),
      'frames': n('framesDecoded'),
      'lost': n('packetsLost'),
      'dropped': n('framesDropped'),
      'freeze': n('freezeCount'),
      'jbDelay': n('jitterBufferDelay'),
      'jbCount': n('jitterBufferEmittedCount'),
    };
    final last = _lastStats, at = _lastStatsAt;
    if (last == null || at == null) {
      _lastStats = cur;
      _lastStatsAt = now;
      return;
    }
    final secs = now.difference(at).inMilliseconds / 1000;
    if (secs < 9.5) return;
    _lastStats = cur;
    _lastStatsAt = now;
    num d(String k) => cur[k]! - last[k]!;
    final jbCount = d('jbCount');
    final dc = _dc;
    if (dc == null || dc.state != RTCDataChannelState.RTCDataChannelOpen) return;
    dc.send(RTCDataChannelMessage(jsonEncode({
      't': 'stats',
      'w': n('frameWidth'),
      'h': n('frameHeight'),
      'fps': d('frames') / secs,
      'kbps': d('bytes') * 8 / secs / 1000,
      'lost': d('lost'),
      'dropped': d('dropped'),
      'freeze': d('freeze'),
      'jb': jbCount > 0 ? d('jbDelay') / jbCount * 1000 : 0,
    })));
  }

  void _ctl(Map<String, dynamic> m) {
    if (_viewOnly) return;
    final dc = _dc;
    if (dc != null && dc.state == RTCDataChannelState.RTCDataChannelOpen) {
      dc.send(RTCDataChannelMessage(jsonEncode(m)));
    }
  }

  void _touch(int action, PointerEvent e, Size size) {
    if (_desktop) return _deskTouch(action, e, size);
    final x = (e.localPosition.dx / size.width).clamp(0.0, 1.0);
    final y = (e.localPosition.dy / size.height).clamp(0.0, 1.0);
    _ctl({'t': 'touch', 'a': action, 'id': e.pointer % 1000, 'x': x, 'y': y});
  }

  // ── 電腦螢幕的觸控 ──
  // 一根手指＝滑鼠左鍵（按下後稍等一下，確定不是兩指手勢才送出）；
  // 兩指捏合＝放大縮小；兩指拖曳＝放大時移動畫面、沒放大時捲動；兩指輕點＝滑鼠右鍵。
  final Map<int, Offset> _pts = {};
  int? _primary; // 可能變成滑鼠左鍵的那根手指
  bool _primaryDown = false; // 已經送出滑鼠按下
  Offset _primaryStart = Offset.zero;
  Timer? _downTimer;
  bool _gesture = false; // 兩指手勢進行中（直到手指都放開）
  bool _gMoved = false;
  double _gDist = 1, _gScale = 1;
  Offset _gFocal = Offset.zero, _gStartFocal = Offset.zero;
  double _wheelY = 0, _wheelX = 0;
  // 觸控板模式：手指滑動＝移動游標，點一下＝按下去；點一下馬上再按住拖曳＝拖曳
  bool _trackpad = false;
  Offset _cursor = const Offset(0.5, 0.5); // 游標位置（0～1）
  Offset _lastPos = Offset.zero;
  bool _tpMoved = false, _tpDrag = false;
  DateTime _lastTapUp = DateTime(0);

  /// 手機畫面上的點 → 電腦畫面上的位置（0～1）
  Map<String, double> _map(Offset p) {
    final q = (p - _pan) / _scale;
    return {'x': (q.dx / _size.width).clamp(0.0, 1.0), 'y': (q.dy / _size.height).clamp(0.0, 1.0)};
  }

  void _mouse(String a, int b, Offset p) => _ctl({'t': 'mouse', 'a': a, 'b': b, ..._map(p)});
  void _mouseAt(String a, int b) => _ctl({'t': 'mouse', 'a': a, 'b': b, 'x': _cursor.dx, 'y': _cursor.dy});

  /// 放大時游標快跑出畫面，就跟著移動畫面
  void _followCursor(Size size) {
    if (_scale <= 1) return;
    const m = 40.0;
    final sp = _pan + Offset(_cursor.dx * size.width, _cursor.dy * size.height) * _scale;
    var d = Offset.zero;
    if (sp.dx < m) d += Offset(m - sp.dx, 0);
    if (sp.dx > size.width - m) d += Offset(size.width - m - sp.dx, 0);
    if (sp.dy < m) d += Offset(0, m - sp.dy);
    if (sp.dy > size.height - m) d += Offset(0, size.height - m - sp.dy);
    _pan = _clampPan(_pan + d, size, _scale);
  }

  Offset _clampPan(Offset o, Size size, double s) => Offset(
        o.dx.clamp(size.width * (1 - s), 0.0),
        o.dy.clamp(size.height * (1 - s), 0.0),
      );

  void _resetZoom() {
    _scale = 1;
    _pan = Offset.zero;
  }

  void _sendPrimaryDown() {
    _downTimer?.cancel();
    if (_primary == null || _primaryDown) return;
    _primaryDown = true;
    final b = _rightNext ? 1 : 0;
    _mouse('m', 0, _primaryStart);
    _mouse('d', b, _primaryStart);
  }

  void _deskTouch(int action, PointerEvent e, Size size) {
    _size = size;
    final pos = e.localPosition;
    if (action == 0) {
      _pts[e.pointer] = pos;
      if (_pts.length == 1 && !_gesture) {
        _primary = e.pointer;
        _primaryDown = false;
        _primaryStart = pos;
        _downTimer?.cancel();
        if (_trackpad) {
          _lastPos = pos;
          _tpMoved = false;
          _tpDrag = DateTime.now().difference(_lastTapUp).inMilliseconds < 350;
          return;
        }
        _downTimer = Timer(const Duration(milliseconds: 120), _sendPrimaryDown);
      } else if (_pts.length == 2) {
        // 第二根手指：改成兩指手勢，已經按下的滑鼠先放開
        _downTimer?.cancel();
        if (_primary != null && _primaryDown) {
          if (_trackpad) {
            _mouseAt('u', _rightNext ? 1 : 0);
          } else {
            _mouse('u', _rightNext ? 1 : 0, _pts[_primary] ?? _primaryStart);
          }
          if (_rightNext) setState(() => _rightNext = false);
        }
        _primary = null;
        _primaryDown = false;
        _gesture = true;
        _gMoved = false;
        final v = _pts.values.toList();
        _gDist = (v[0] - v[1]).distance.clamp(1.0, double.infinity);
        _gScale = _scale;
        _gFocal = _gStartFocal = (v[0] + v[1]) / 2;
        _wheelX = _wheelY = 0;
      }
      return;
    }
    if (action == 2) {
      if (!_pts.containsKey(e.pointer)) return;
      _pts[e.pointer] = pos;
      if (_gesture) {
        if (_pts.length < 2) return;
        final v = _pts.values.take(2).toList();
        final dist = (v[0] - v[1]).distance;
        final focal = (v[0] + v[1]) / 2;
        final delta = focal - _gFocal;
        _gFocal = focal;
        if ((dist - _gDist).abs() > 12 || (focal - _gStartFocal).distance > 12) _gMoved = true;
        final ns = (_gScale * dist / _gDist).clamp(1.0, 5.0);
        if (ns != _scale || _scale > 1) {
          // 以兩指中心為準放大，並跟著兩指移動
          final c = (focal - delta - _pan) / _scale;
          setState(() {
            _pan = _clampPan(focal - c * ns, size, ns);
            _scale = ns;
          });
        } else {
          // 沒放大：兩指拖曳＝捲動（手指往下＝往上捲）
          _wheelY += delta.dy * 4;
          _wheelX -= delta.dx * 4;
          final at = _trackpad ? {'x': _cursor.dx, 'y': _cursor.dy} : _map(focal);
          if (_wheelY.abs() >= 40 || _wheelX.abs() >= 40) {
            _ctl({'t': 'wheel', 'dy': _wheelY.round(), 'dx': _wheelX.round(), ...at});
            _wheelX = _wheelY = 0;
          }
        }
        return;
      }
      if (e.pointer != _primary) return;
      if (_trackpad) {
        final d = pos - _lastPos;
        _lastPos = pos;
        if (!_tpMoved) {
          if ((pos - _primaryStart).distance < 8) return;
          _tpMoved = true;
          if (_tpDrag) {
            _primaryDown = true;
            _mouseAt('d', _rightNext ? 1 : 0);
          }
        }
        const speed = 1.6;
        setState(() {
          _cursor = Offset(
            (_cursor.dx + d.dx * speed / (size.width * _scale)).clamp(0.0, 1.0),
            (_cursor.dy + d.dy * speed / (size.height * _scale)).clamp(0.0, 1.0),
          );
          _followCursor(size);
        });
        _mouseAt('m', 0);
        return;
      }
      if (!_primaryDown) {
        if ((pos - _primaryStart).distance < 10) return;
        _sendPrimaryDown();
      }
      _mouse('m', 0, pos);
      return;
    }
    // 放開或取消
    _pts.remove(e.pointer);
    if (e.pointer == _primary && _trackpad) {
      final b = _rightNext ? 1 : 0;
      if (_primaryDown) {
        _mouseAt('u', b);
        _lastTapUp = DateTime(0);
      } else if (!_tpMoved) {
        // 點一下＝在游標位置按一下
        _mouseAt('m', 0);
        _mouseAt('d', b);
        _mouseAt('u', b);
        _lastTapUp = _tpDrag ? DateTime(0) : DateTime.now();
      }
      _primary = null;
      _primaryDown = false;
      if (_rightNext) setState(() => _rightNext = false);
    } else if (e.pointer == _primary) {
      _downTimer?.cancel();
      if (!_primaryDown) _sendPrimaryDown();
      _mouse('u', _rightNext ? 1 : 0, pos);
      _primary = null;
      _primaryDown = false;
      if (_rightNext) setState(() => _rightNext = false);
    }
    if (_gesture && _pts.isEmpty) {
      _gesture = false;
      if (!_gMoved) {
        // 兩指輕點＝滑鼠右鍵
        if (_trackpad) {
          _mouseAt('m', 0);
          _mouseAt('d', 1);
          _mouseAt('u', 1);
        } else {
          _mouse('m', 0, _gStartFocal);
          _mouse('d', 1, _gStartFocal);
          _mouse('u', 1, _gStartFocal);
        }
      }
    }
  }

  /// 切換要看的螢幕或視窗
  Future<void> _switchTarget() async {
    (String, String)? pick;
    try {
      pick = await pickDesktopTarget(context, _client,
          hostId: widget.hostId, hostName: widget.hostName.isEmpty ? tr('電腦', 'Computer') : widget.hostName, current: _deviceId);
    } catch (e) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('讀取視窗失敗：$e', "Couldn't load windows: $e"))));
      return;
    }
    if (pick == null || !mounted || pick.$1 == _deviceId) return;
    setState(() {
      _deviceId = pick!.$1;
      _deviceName = pick.$2;
      _resetZoom();
    });
    _watch();
  }

  /// 組合鍵：先按住修飾鍵，再按一下按鍵
  void _combo(List<int> mods, int vk) {
    for (final m in mods) {
      _ctl({'t': 'vk', 'a': 0, 'k': m});
    }
    _vk(vk);
    for (final m in mods.reversed) {
      _ctl({'t': 'vk', 'a': 1, 'k': m});
    }
  }

  /// 更多按鍵：點了不會關掉，可以連按
  void _moreKeys() {
    const ctrl = 17, alt = 18, shift = 16, win = 91;
    final keys = <(String, List<int>, int)>[
      ('Esc', [], 27), ('Tab', [], 9), ('Space', [], 32), ('Del', [], 46),
      ('←', [], 37), ('↑', [], 38), ('↓', [], 40), ('→', [], 39),
      ('Home', [], 36), ('End', [], 35), ('PgUp', [], 33), ('PgDn', [], 34),
      ('Ctrl+C', [ctrl], 67), ('Ctrl+X', [ctrl], 88), ('Ctrl+Z', [ctrl], 90), ('Ctrl+Y', [ctrl], 89),
      ('Ctrl+A', [ctrl], 65), ('Ctrl+S', [ctrl], 83), ('Ctrl+F', [ctrl], 70), ('Shift+Tab', [shift], 9),
      ('Alt+Tab', [alt], 9), ('Alt+F4', [alt], 115), ('Win', [], win), ('Win+D', [win], 68),
      for (var i = 1; i <= 12; i++) ('F$i', <int>[], 111 + i),
    ];
    showModalBottomSheet<void>(
      context: context,
      barrierColor: Colors.transparent,
      isScrollControlled: true,
      builder: (c) => SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.of(c).size.height * 0.6),
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(10, 10, 10, 12),
            child: Wrap(spacing: 6, runSpacing: 6, children: [
              for (final k in keys)
                SizedBox(
                  width: 78,
                  height: 40,
                  child: OutlinedButton(
                    style: OutlinedButton.styleFrom(padding: EdgeInsets.zero),
                    onPressed: () => _combo(k.$2, k.$3),
                    child: Text(k.$1, style: const TextStyle(fontSize: 13)),
                  ),
                ),
            ]),
          ),
        ),
      ),
    );
  }

  String? _lastClip;

  /// 那台電腦複製了文字：放進手機的剪貼簿。
  void _gotClip(String s) {
    if (s.isEmpty || !mounted) return;
    _lastClip = s;
    Clipboard.setData(ClipboardData(text: s));
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(tr('已複製那台電腦的文字', 'Copied text from that computer')), duration: const Duration(seconds: 2)));
  }

  /// 把手機剪貼簿的文字貼到電腦（設定電腦的剪貼簿後按 Ctrl+V）。
  Future<void> _paste() async {
    final t = (await Clipboard.getData(Clipboard.kTextPlain))?.text ?? '';
    if (t.isEmpty) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(tr('手機的剪貼簿沒有文字', "The phone's clipboard has no text"))));
      return;
    }
    if (t.length > 60000) return;
    if (t != _lastClip) {
      _lastClip = t;
      _ctl({'t': 'clip', 's': t});
    }
    _ctl({'t': 'vk', 'a': 0, 'k': 17});
    _vk(86);
    _ctl({'t': 'vk', 'a': 1, 'k': 17});
  }

  void _vk(int vk) {
    _ctl({'t': 'vk', 'a': 0, 'k': vk});
    _ctl({'t': 'vk', 'a': 1, 'k': vk});
  }

  // ---------- 打字列：用手機鍵盤（可以打中文）輸入到模擬器或電腦 ----------
  final _typeCtl = TextEditingController();
  final _typeFocus = FocusNode();
  bool _typing = false;
  bool _typingAuto = false; // 是對方的輸入框叫出來的（對方關掉輸入框時一起收起來）

  void _openTyping({bool auto = false}) {
    if (_viewOnly) return;
    setState(() {
      _typing = true;
      _typingAuto = auto;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _typeFocus.requestFocus());
  }

  void _closeTyping() {
    _typeFocus.unfocus();
    setState(() {
      _typing = false;
      _typingAuto = false;
    });
  }

  /// 對方的輸入框打開／關掉了（點到對話框、搜尋欄…）
  void _remoteIme(bool show) {
    if (!mounted || _viewOnly) return;
    if (show && !_typing) _openTyping(auto: true);
    if (!show && _typing && _typingAuto && _typeCtl.text.isEmpty) _closeTyping();
  }

  void _sendTyped() {
    final t = _typeCtl.text;
    if (t.isEmpty) return;
    _ctl({'t': 'text', 's': t});
    _typeCtl.clear();
    _typingAuto = false; // 打過字就不要自動收起來
  }

  /// 刪除、Enter：模擬器送 Android 按鍵碼，電腦送 Windows 虛擬鍵碼
  void _typeKey(bool enter) {
    if (_desktop) {
      _vk(enter ? 13 : 8);
    } else {
      final c = enter ? 66 : 67;
      _ctl({'t': 'kc', 'a': 0, 'c': c, 'm': 0, 'r': 0});
      _ctl({'t': 'kc', 'a': 1, 'c': c, 'm': 0, 'r': 0});
    }
  }

  void _typeText() => _typing ? _closeTyping() : _openTyping();

  Widget _typingBar(Palette p) => Material(
        color: p.surface,
        elevation: 6,
        borderRadius: BorderRadius.circular(12),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 4, 4, 4),
          child: Row(children: [
            Expanded(
              child: TextField(
                controller: _typeCtl,
                focusNode: _typeFocus,
                style: TextStyle(color: p.text, fontSize: 15),
                textInputAction: TextInputAction.send,
                decoration: InputDecoration(
                  isDense: true,
                  border: InputBorder.none,
                  hintText: _desktop ? tr('打在電腦的游標位置', "Types at the computer's cursor") : tr('打在模擬器的輸入框', "Types into the emulator's text field"),
                  hintStyle: TextStyle(color: p.text3),
                ),
                // 鍵盤的「送出」：送文字再按 Enter（聊天、搜尋都是這樣用）
                onSubmitted: (_) {
                  _sendTyped();
                  _typeKey(true);
                  _typeFocus.requestFocus();
                },
              ),
            ),
            IconButton(tooltip: tr('只送文字（不按 Enter）', 'Send text only (no Enter)'), icon: Icon(Icons.send_outlined, color: p.accent, size: 20), onPressed: () {
              _sendTyped();
              _typeFocus.requestFocus();
            }),
            IconButton(tooltip: tr('刪除', 'Delete'), icon: Icon(Icons.backspace_outlined, color: p.text, size: 20), onPressed: () => _typeKey(false)),
            IconButton(tooltip: 'Enter', icon: Icon(Icons.keyboard_return, color: p.text, size: 20), onPressed: () => _typeKey(true)),
            IconButton(tooltip: tr('收起鍵盤', 'Hide keyboard'), icon: Icon(Icons.keyboard_hide_outlined, color: p.text2, size: 20), onPressed: _closeTyping),
          ]),
        ),
      );

  Future<void> _pickQuality() async {
    final result = await showModalBottomSheet<(String, int)>(
      context: context,
      builder: (c) => SafeArea(
        child: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            ListTile(
                title: Text(tr('畫質', 'Quality')),
                subtitle: Text(_desktop
                    ? tr('電腦螢幕每種畫質都可以 60fps', 'Computer screens can do 60fps at any quality')
                    : tr('1080p 以上每秒 24 格；要動作流暢選 900p 以下', '1080p and up run at 24fps; for smooth motion choose 900p or lower'))),
            for (final fps in [30, 60])
              for (final q in qualityLabels.keys)
                if (fps == 30 || _desktop || quality60.contains(q))
                ListTile(
                  title: Text('${qualityLabels[q]} · ${_desktop ? fps : qualityFpsCap[q] ?? fps}fps'),
                  trailing: (q == store.quality && fps == store.fps) ? const Icon(Icons.check) : null,
                  onTap: () => Navigator.pop(c, (q, fps)),
                ),
          ]),
        ),
      ),
    );
    if (result == null) return;
    await store.saveQuality(result.$1, result.$2);
    _watch();
  }

  @override
  void dispose() {
    _typeCtl.dispose();
    _typeFocus.dispose();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    Prefs.keepScreenOn(false);
    _downTimer?.cancel();
    _retryTimer?.cancel();
    _dropTimer?.cancel();
    SystemChrome.setPreferredOrientations([DeviceOrientation.portraitUp]);
    _statsTimer?.cancel();
    _hideTimer?.cancel();
    _sub?.cancel();
    _client.send({'type': 'stop'});
    _client.close();
    _pc?.close();
    _renderer.srcObject = null;
    _renderer.dispose();
    super.dispose();
  }


  /// 疊在畫面上的小面板（白天白底、黑夜深底）
  Widget _panel(Palette p, Widget child) => DecoratedBox(
        decoration: BoxDecoration(
          color: p.overlay,
          borderRadius: BorderRadius.circular(6),
          boxShadow: const [BoxShadow(color: Color(0x33000000), blurRadius: 3, offset: Offset(0, 1))],
        ),
        child: ClipRRect(borderRadius: BorderRadius.circular(6), child: child),
      );

  Widget _key(Palette p, IconData icon, String tip, VoidCallback onTap) => Tooltip(
        message: tip,
        child: InkWell(onTap: onTap, child: SizedBox(width: 48, height: 48, child: Icon(icon, size: 20, color: p.text))),
      );

  Widget _textKey(Palette p, String label, String tip, VoidCallback onTap) => Tooltip(
        message: tip,
        child: InkWell(
          onTap: onTap,
          child: SizedBox(
            width: 48,
            height: 48,
            child: Center(child: Text(label, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: p.text))),
          ),
        ),
      );

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final landscape = _videoW >= _videoH;
    List<Widget> keyList(bool vertical) {
      final sep = vertical ? Container(width: 48, height: 1, color: p.line) : Container(width: 1, height: 48, color: p.line);
      if (_desktop) {
        return [
          _key(p, Icons.keyboard_outlined, tr('輸入文字', 'Type text'), _typeText),
          sep,
          _key(p, Icons.content_paste, tr('貼上手機剪貼簿的文字', "Paste the phone's clipboard text"), _paste),
          sep,
          _key(p, Icons.keyboard_return, 'Enter', () => _vk(13)),
          sep,
          _key(p, Icons.backspace_outlined, tr('刪除', 'Delete'), () => _vk(8)),
          sep,
          _key(p, _trackpad ? Icons.mouse_outlined : Icons.touch_app_outlined,
              _trackpad
                  ? tr('觸控板模式：滑動移動游標、點一下按下去（按一下改成直接點）', 'Trackpad mode: slide to move the cursor, tap to click (press for direct touch)')
                  : tr('直接點：點哪裡按哪裡（按一下改成觸控板模式）', 'Direct touch: tap where you want to click (press for trackpad mode)'), () {
            setState(() => _trackpad = !_trackpad);
            Prefs.set('trackpad', _trackpad ? '1' : '0');
            ScaffoldMessenger.of(context)
              ..hideCurrentSnackBar()
              ..showSnackBar(SnackBar(
                  content: Text(_trackpad
                      ? tr('觸控板模式：滑動移動游標，點一下按下去，點一下馬上按住拖曳＝拖曳', 'Trackpad mode: slide to move the cursor, tap to click, tap then hold to drag')
                      : tr('直接點：點哪裡就按哪裡', 'Direct touch: tap where you want to click')),
                  duration: const Duration(seconds: 3)));
          }),
          sep,
          _key(p, Icons.keyboard_command_key, tr('更多按鍵（Esc、方向鍵、Ctrl+C、F1～F12…）', 'More keys (Esc, arrows, Ctrl+C, F1–F12…)'), _moreKeys),
          sep,
          if (_scale > 1) ...[
            _key(p, Icons.zoom_out_map, tr('還原大小', 'Reset zoom'), () => setState(_resetZoom)),
            sep,
          ],
          if (widget.switchable) ...[
            _key(p, Icons.swap_horiz, tr('切換螢幕或視窗', 'Switch screen or window'), _switchTarget),
            sep,
          ],
          if (_audio != null) ...[
            _key(p, _muted ? Icons.volume_off_outlined : Icons.volume_up_outlined, _muted ? tr('開啟聲音', 'Unmute') : tr('靜音', 'Mute'), () {
              setState(() => _muted = !_muted);
              _audio?.enabled = !_muted;
            }),
            sep,
          ],
          Tooltip(
            message: tr('下一次點擊＝滑鼠右鍵', 'Next tap is a right-click'),
            child: InkWell(
              onTap: () => setState(() => _rightNext = !_rightNext),
              child: SizedBox(
                width: 48,
                height: 48,
                child: Center(child: Text(tr('右鍵', 'Right'), style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: _rightNext ? p.accent : p.text))),
              ),
            ),
          ),
        ];
      }
      return [
        if (_audio != null) ...[
          _key(p, _muted ? Icons.volume_off_outlined : Icons.volume_up_outlined, _muted ? tr('開啟聲音', 'Unmute') : tr('靜音', 'Mute'), () {
            setState(() => _muted = !_muted);
            _audio?.enabled = !_muted;
          }),
          sep,
        ],
        _key(p, Icons.keyboard_outlined, tr('打字（點到輸入框時也會自動跳出）', 'Type (also opens when you tap a text field)'), _typeText),
        sep,
        _key(p, Icons.arrow_back, tr('返回', 'Back'), () => _ctl({'t': 'key', 'k': 'back'})),
        sep,
        _key(p, Icons.circle_outlined, tr('主畫面', 'Home'), () => _ctl({'t': 'key', 'k': 'home'})),
        sep,
        _key(p, Icons.crop_square, tr('最近使用', 'Recent apps'), () => _ctl({'t': 'key', 'k': 'recents'})),
        sep,
        _textKey(p, tr('音量−', 'Vol−'), tr('模擬器音量調小', 'Emulator volume down'), () => _ctl({'t': 'key', 'k': 'voldown'})),
        sep,
        _textKey(p, tr('音量＋', 'Vol+'), tr('模擬器音量調大', 'Emulator volume up'), () => _ctl({'t': 'key', 'k': 'volup'})),
      ];
    }
    final video = Center(
      child: AspectRatio(
        aspectRatio: _videoW / _videoH,
        child: LayoutBuilder(
          builder: (context, c) {
            final size = Size(c.maxWidth, c.maxHeight);
            // 畫面大小變了（轉向）時，放大後的位置不要跑出範圍
            _size = size;
            _pan = _clampPan(_pan, size, _scale);
            return Listener(
              behavior: HitTestBehavior.opaque,
              onPointerDown: (e) => _touch(0, e, size),
              onPointerMove: (e) => _touch(2, e, size),
              onPointerUp: (e) => _touch(1, e, size),
              onPointerCancel: (e) => _touch(1, e, size),
              child: ClipRect(
                child: Stack(children: [
                  Positioned.fill(
                    child: Transform.translate(
                      offset: _pan,
                      child: Transform.scale(
                        scale: _scale,
                        alignment: Alignment.topLeft,
                        child: RTCVideoView(_renderer, objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitContain),
                      ),
                    ),
                  ),
                  if (_desktop && _trackpad)
                    Positioned(
                      left: _pan.dx + _cursor.dx * size.width * _scale - 9,
                      top: _pan.dy + _cursor.dy * size.height * _scale - 9,
                      child: IgnorePointer(
                        child: Container(
                          width: 18,
                          height: 18,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: const Color(0x33FFFFFF),
                            border: Border.all(color: Colors.white, width: 2),
                            boxShadow: const [BoxShadow(color: Color(0x99000000), blurRadius: 3)],
                          ),
                        ),
                      ),
                    ),
                ]),
              ),
            );
          },
        ),
      ),
    );
    final note = [if (_viewOnly) tr('只能觀看', 'View only'), if (_path.isNotEmpty) _path, if (_status.isNotEmpty) _status].join(tr('　', '  '));
    const mono = TextStyle(fontFeatures: [FontFeature.tabularFigures()], fontSize: 12);
    final top = _panel(
      p,
      SizedBox(
        height: 36,
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Tooltip(
            message: tr('離開', 'Leave'),
            child: InkWell(
              onTap: () => Navigator.of(context).pop(),
              child: Container(
                width: 36,
                height: 36,
                decoration: BoxDecoration(border: Border(right: BorderSide(color: p.line))),
                child: Icon(Icons.close, size: 18, color: p.text),
              ),
            ),
          ),
          const SizedBox(width: 10),
          Container(width: 6, height: 6, decoration: BoxDecoration(color: _hasVideo ? p.live : p.text3, shape: BoxShape.circle)),
          const SizedBox(width: 8),
          Text(trServer(_deviceName), style: TextStyle(color: p.text, fontWeight: FontWeight.w600, fontSize: 13)),
          if (widget.hostName.isNotEmpty) ...[
            const SizedBox(width: 8),
            Text(widget.hostName, style: TextStyle(color: p.text2, fontSize: 13)),
          ],
          if (_latency.isNotEmpty) ...[
            const SizedBox(width: 8),
            Text(_latency, style: mono.copyWith(color: p.text2)),
          ],
          const SizedBox(width: 12),
        ]),
      ),
    );
    final quality = _panel(
      p,
      InkWell(
        onTap: _pickQuality,
        child: SizedBox(
          height: 32,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10),
            child: Center(
              child: Text(store.quality == 'original' ? tr('原始畫質', 'Original') : '${store.quality}p', style: mono.copyWith(color: p.accent, fontWeight: FontWeight.w600)),
            ),
          ),
        ),
      ),
    );
    final notePanel = note.isEmpty
        ? null
        : _panel(p, Padding(padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7), child: Text(note, style: TextStyle(color: p.text, fontSize: 13))));
    // 按鍵多的時候放不下就可以滑動
    final keysV = _panel(p, SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: keyList(true))));
    final keysH = _panel(p, SingleChildScrollView(scrollDirection: Axis.horizontal, child: Row(mainAxisSize: MainAxisSize.min, children: keyList(false))));

    return Scaffold(
      backgroundColor: Colors.black,
      body: SafeArea(
        child: LayoutBuilder(builder: (context, c) {
          // 算出遊戲畫面實際佔的範圍，控制項優先放進旁邊的黑邊，不蓋到遊戲
          final ar = _videoW / _videoH;
          final w = c.maxWidth, h = c.maxHeight;
          final side = w / h > ar ? (w - h * ar) / 2 : 0.0; // 左右黑邊寬
          final band = w / h > ar ? 0.0 : (h - w / ar) / 2; // 上下黑邊高

          final List<Widget> chrome;
          if (side >= 64) {
            // 左右有黑邊（例如寬螢幕手機橫放）：左邊放資訊和畫質，右邊放按鍵
            chrome = [
              Positioned(
                left: 0,
                top: 0,
                bottom: 0,
                width: side,
                child: Padding(
                  padding: const EdgeInsets.all(6),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    _railInfo(p, mono),
                    if (notePanel != null) ...[const SizedBox(height: 6), Flexible(child: notePanel)],
                    const Spacer(),
                    quality,
                  ]),
                ),
              ),
              if (!_viewOnly) Positioned(right: 0, top: 0, bottom: 0, width: side, child: Center(child: keysV)),
            ];
          } else if (band >= 44) {
            // 上下有黑邊（例如 Z Fold 打開、直拿）：上面放資訊和畫質，下面放按鍵
            chrome = [
              Positioned(
                left: 8,
                right: 8,
                top: 0,
                height: band,
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Row(children: [
                    top,
                    if (notePanel != null) ...[const SizedBox(width: 6), Flexible(child: notePanel)],
                    const Spacer(),
                    const SizedBox(width: 6),
                    quality,
                  ]),
                ),
              ),
              if (!_viewOnly) Positioned(left: 0, right: 0, bottom: 0, height: band, child: Center(child: keysH)),
            ];
          } else {
            // 沒有黑邊：疊在畫面上，4 秒沒動就收起來；點右邊的小把手再叫出來
            chrome = [
              Positioned.fill(
                child: IgnorePointer(
                  ignoring: !_chromeShown,
                  child: AnimatedOpacity(
                    opacity: _chromeShown ? 1 : 0,
                    duration: const Duration(milliseconds: 200),
                    child: Listener(
                      onPointerDown: (_) => _showChrome(),
                      child: Stack(children: [
                        Positioned(
                          left: 10,
                          top: 10,
                          right: 10,
                          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                            top,
                            if (notePanel != null) ...[const SizedBox(height: 6), notePanel],
                          ]),
                        ),
                        if (!_viewOnly)
                          landscape
                              ? Positioned(right: 10, top: 0, bottom: 0, child: Center(child: keysV))
                              : Positioned(left: 0, right: 0, bottom: 10, child: Center(child: keysH)),
                        Positioned(left: 10, bottom: landscape || _viewOnly ? 10 : 68, child: quality),
                      ]),
                    ),
                  ),
                ),
              ),
              if (!_chromeShown)
                Positioned(
                  right: 0,
                  top: 0,
                  bottom: 0,
                  child: Center(
                    child: GestureDetector(
                      onTap: _showChrome,
                      child: Container(
                        width: 22,
                        height: 56,
                        decoration: const BoxDecoration(
                          color: Color(0x66000000),
                          borderRadius: BorderRadius.horizontal(left: Radius.circular(8)),
                        ),
                        child: const Icon(Icons.chevron_left, size: 18, color: Colors.white70),
                      ),
                    ),
                  ),
                ),
            ];
          }
          return Stack(children: [
            Positioned.fill(child: video),
            ...chrome,
            if (_typing) Positioned(left: 8, right: 8, bottom: 8, child: _typingBar(p)),
          ]);
        }),
      ),
    );
  }

  /// 放在左側黑邊裡的直式資訊：離開、名稱、電腦、延遲
  Widget _railInfo(Palette p, TextStyle mono) => _panel(
        p,
        Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisSize: MainAxisSize.min, children: [
          InkWell(
            onTap: () => Navigator.of(context).pop(),
            child: Container(
              height: 36,
              alignment: Alignment.centerLeft,
              padding: const EdgeInsets.only(left: 9),
              decoration: BoxDecoration(border: Border(bottom: BorderSide(color: p.line))),
              child: Icon(Icons.close, size: 18, color: p.text),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(8, 8, 6, 9),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(trServer(_deviceName),
                  maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(color: p.text, fontWeight: FontWeight.w600, fontSize: 13)),
              const SizedBox(height: 2),
              Row(children: [
                Container(width: 6, height: 6, decoration: BoxDecoration(color: _hasVideo ? p.live : p.text3, shape: BoxShape.circle)),
                const SizedBox(width: 5),
                Expanded(
                  child: Text(widget.hostName, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(color: p.text2, fontSize: 12)),
                ),
              ]),
              if (_latency.isNotEmpty) Text(_latency, style: mono.copyWith(color: p.text2)),
            ]),
          ),
        ]),
      );
}
