import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'agent_client.dart';
import 'store.dart';
import 'theme.dart';

const qualityLabels = {'original': '原始', '1080': '1080p', '900': '900p', '720': '720p', '540': '540p'};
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
  });

  final Endpoint endpoint;
  final String hostId;
  final String deviceId;
  final String deviceName;
  final String hostName;

  @override
  State<ViewerPage> createState() => _ViewerPageState();
}

class _ViewerPageState extends State<ViewerPage> {
  final _renderer = RTCVideoRenderer();
  late final AgentClient _client = AgentClient(widget.endpoint);
  RTCPeerConnection? _pc;
  RTCDataChannel? _dc;
  StreamSubscription? _sub;
  String _status = '連線中…';
  int _videoW = 1280;
  int _videoH = 720;
  bool _hasVideo = false;
  bool _viewOnly = false;
  // 電腦螢幕（desktop、desktop:螢幕編號）或單一視窗（win:視窗代碼）：觸控＝滑鼠左鍵，另外有鍵盤和右鍵
  bool get _desktop => isDesktopLikeId(widget.deviceId);
  bool _rightNext = false; // 下一次點擊當成滑鼠右鍵
  MediaStreamTrack? _audio; // 聲音（電腦，或 Android 11 以上的模擬器）
  bool _muted = false;
  int? _rightPointer;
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
    _start();
  }

  Future<void> _start() async {
    try {
      await _renderer.initialize();
      await _client.connect();
      _sub = _client.messages.listen(_onMessage);
      _watch();
    } catch (e) {
      if (mounted) setState(() => _status = '$e');
    }
  }

  void _watch() {
    setState(() {
      _status = '啟動畫面擷取（${qualityLabels[store.quality]} ${_desktop ? store.fps : qualityFpsCap[store.quality] ?? store.fps}fps）…';
      _hasVideo = false;
    });
    _client.send({
      'type': 'watch',
      'host': widget.hostId,
      'device': widget.deviceId,
      'quality': store.quality,
      'fps': store.fps,
    });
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
        setState(() => _status = '錯誤：${m['message']}');
        break;
      case 'closed':
        setState(() => _status = '串流已關閉');
        break;
      case 'disconnected':
        setState(() => _status = (m['code'] == 4003) ? '分享已被撤銷' : '與電腦的連線中斷');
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
        } catch (_) {}
      };
    };
    final gathered = Completer<void>();
    pc.onIceGatheringState = (s) {
      if (s == RTCIceGatheringState.RTCIceGatheringStateComplete && !gathered.isCompleted) gathered.complete();
    };
    pc.onConnectionState = (s) {
      if (!mounted) return;
      setState(() => _status = switch (s) {
            RTCPeerConnectionState.RTCPeerConnectionStateConnected => '',
            RTCPeerConnectionState.RTCPeerConnectionStateConnecting => '建立直接連線…',
            RTCPeerConnectionState.RTCPeerConnectionStateFailed =>
              '無法直接連線：目前的網路不允許點對點連線。可以換成有 IPv6 的行動網路，或在電腦端「外面連線檢查」看建議',
            RTCPeerConnectionState.RTCPeerConnectionStateDisconnected => '連線中斷',
            _ => _status,
          });
      if (s == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
        Future.delayed(const Duration(milliseconds: 500), _detectPath);
        _statsTimer?.cancel();
        _statsTimer = Timer.periodic(const Duration(seconds: 2), (_) => _readLatency());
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
          ? 'IPv6 直連'
          : privateV4
              ? '區網直連'
              : tailscale
                  ? 'Tailscale'
                  : type == 'host'
                      ? 'IPv4 直連'
                      : 'IPv4 打洞直連';
      if (mounted) setState(() => _path = _client.via == 'nostr' ? '$path（在外面）' : path);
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
      for (final r in await pc.getStats()) {
        if (r.type == 'candidate-pair' && r.values['nominated'] == true && r.values['currentRoundTripTime'] is num) {
          rtt = (r.values['currentRoundTripTime'] as num).toDouble();
        }
      }
      if (rtt != null && mounted) setState(() => _latency = '${(rtt! * 1000).round()} ms');
    } catch (_) {}
  }

  void _ctl(Map<String, dynamic> m) {
    if (_viewOnly) return;
    final dc = _dc;
    if (dc != null && dc.state == RTCDataChannelState.RTCDataChannelOpen) {
      dc.send(RTCDataChannelMessage(jsonEncode(m)));
    }
  }

  void _touch(int action, PointerEvent e, Size size) {
    final x = (e.localPosition.dx / size.width).clamp(0.0, 1.0);
    final y = (e.localPosition.dy / size.height).clamp(0.0, 1.0);
    if (_desktop && (_rightNext || _rightPointer == e.pointer)) {
      // 右鍵模式：這一次點擊送滑鼠右鍵
      if (action == 0) {
        _rightPointer = e.pointer;
        _ctl({'t': 'mouse', 'a': 'm', 'b': 0, 'x': x, 'y': y});
        _ctl({'t': 'mouse', 'a': 'd', 'b': 1, 'x': x, 'y': y});
      } else if (action == 1) {
        _ctl({'t': 'mouse', 'a': 'u', 'b': 1, 'x': x, 'y': y});
        _rightPointer = null;
        setState(() => _rightNext = false);
      }
      return;
    }
    _ctl({'t': 'touch', 'a': action, 'id': e.pointer % 1000, 'x': x, 'y': y});
  }

  String? _lastClip;

  /// 那台電腦複製了文字：放進手機的剪貼簿。
  void _gotClip(String s) {
    if (s.isEmpty || !mounted) return;
    _lastClip = s;
    Clipboard.setData(ClipboardData(text: s));
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(const SnackBar(content: Text('已複製那台電腦的文字'), duration: Duration(seconds: 2)));
  }

  /// 把手機剪貼簿的文字貼到電腦（設定電腦的剪貼簿後按 Ctrl+V）。
  Future<void> _paste() async {
    final t = (await Clipboard.getData(Clipboard.kTextPlain))?.text ?? '';
    if (t.isEmpty) {
      if (mounted) ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('手機的剪貼簿沒有文字')));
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

  /// 用手機鍵盤（可以打中文）輸入文字到電腦。
  Future<void> _typeText() async {
    final ctl = TextEditingController();
    final text = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('輸入到電腦'),
        content: TextField(
          controller: ctl,
          autofocus: true,
          decoration: const InputDecoration(hintText: '文字會打在電腦目前的游標位置'),
          onSubmitted: (v) => Navigator.pop(c, v),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(c, ctl.text), child: const Text('送出')),
        ],
      ),
    );
    if (text != null && text.isNotEmpty) _ctl({'t': 'text', 's': text});
  }

  Future<void> _pickQuality() async {
    final result = await showModalBottomSheet<(String, int)>(
      context: context,
      builder: (c) => SafeArea(
        child: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            ListTile(title: const Text('畫質'), subtitle: Text(_desktop ? '電腦螢幕每種畫質都可以 60fps' : '1080p 以上每秒 24 格；要動作流暢選 900p 以下')),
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
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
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

  @override
  Widget build(BuildContext context) {
    final p = Palette.of(context);
    final landscape = _videoW >= _videoH;
    List<Widget> keyList(bool vertical) {
      final sep = vertical ? Container(width: 48, height: 1, color: p.line) : Container(width: 1, height: 48, color: p.line);
      if (_desktop) {
        return [
          _key(p, Icons.keyboard_outlined, '輸入文字', _typeText),
          sep,
          _key(p, Icons.content_paste, '貼上手機剪貼簿的文字', _paste),
          sep,
          _key(p, Icons.keyboard_return, 'Enter', () => _vk(13)),
          sep,
          _key(p, Icons.backspace_outlined, '刪除', () => _vk(8)),
          sep,
          if (_audio != null) ...[
            _key(p, _muted ? Icons.volume_off_outlined : Icons.volume_up_outlined, _muted ? '開啟聲音' : '靜音', () {
              setState(() => _muted = !_muted);
              _audio?.enabled = !_muted;
            }),
            sep,
          ],
          Tooltip(
            message: '下一次點擊＝滑鼠右鍵',
            child: InkWell(
              onTap: () => setState(() => _rightNext = !_rightNext),
              child: SizedBox(
                width: 48,
                height: 48,
                child: Center(child: Text('右鍵', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700, color: _rightNext ? p.accent : p.text))),
              ),
            ),
          ),
        ];
      }
      return [
        if (_audio != null) ...[
          _key(p, _muted ? Icons.volume_off_outlined : Icons.volume_up_outlined, _muted ? '開啟聲音' : '靜音', () {
            setState(() => _muted = !_muted);
            _audio?.enabled = !_muted;
          }),
          sep,
        ],
        _key(p, Icons.arrow_back, '返回', () => _ctl({'t': 'key', 'k': 'back'})),
        sep,
        _key(p, Icons.circle_outlined, '主畫面', () => _ctl({'t': 'key', 'k': 'home'})),
        sep,
        _key(p, Icons.crop_square, '最近使用', () => _ctl({'t': 'key', 'k': 'recents'})),
      ];
    }
    final video = Center(
      child: AspectRatio(
        aspectRatio: _videoW / _videoH,
        child: LayoutBuilder(
          builder: (context, c) {
            final size = Size(c.maxWidth, c.maxHeight);
            return Listener(
              behavior: HitTestBehavior.opaque,
              onPointerDown: (e) => _touch(0, e, size),
              onPointerMove: (e) => _touch(2, e, size),
              onPointerUp: (e) => _touch(1, e, size),
              onPointerCancel: (e) => _touch(1, e, size),
              child: RTCVideoView(_renderer, objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitContain),
            );
          },
        ),
      ),
    );
    final note = [if (_viewOnly) '只能觀看', if (_path.isNotEmpty) _path, if (_status.isNotEmpty) _status].join('　');
    const mono = TextStyle(fontFamily: 'monospace', fontSize: 12);
    final top = _panel(
      p,
      SizedBox(
        height: 36,
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Tooltip(
            message: '離開',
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
          Text(widget.deviceName, style: TextStyle(color: p.text, fontWeight: FontWeight.w600, fontSize: 13)),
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
              child: Text(store.quality == 'original' ? '原始畫質' : '${store.quality}p', style: mono.copyWith(color: p.accent, fontWeight: FontWeight.w600)),
            ),
          ),
        ),
      ),
    );
    final notePanel = note.isEmpty
        ? null
        : _panel(p, Padding(padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7), child: Text(note, style: TextStyle(color: p.text, fontSize: 13))));
    final keysV = _panel(p, Column(mainAxisSize: MainAxisSize.min, children: keyList(true)));
    final keysH = _panel(p, Row(mainAxisSize: MainAxisSize.min, children: keyList(false)));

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
          return Stack(children: [Positioned.fill(child: video), ...chrome]);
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
              Text(widget.deviceName,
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
