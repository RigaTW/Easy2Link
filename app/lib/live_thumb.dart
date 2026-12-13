import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';

import 'agent_client.dart';

/// 主頁卡片上的即時縮圖：一台模擬器一條自己的連線，看 360p、每秒 30 格、沒有聲音、只能看。
/// 只在家裡（區網）用；有畫面之前（或連不上時）卡片照樣顯示截圖。
class LiveThumb {
  LiveThumb(this.endpoint, this.hostId, this.deviceId, this.onChange);

  static const fps = 30;

  final Endpoint endpoint;
  final String hostId;
  final String deviceId;
  final void Function() onChange;

  final renderer = RTCVideoRenderer();
  AgentClient? _client;
  RTCPeerConnection? _pc;
  StreamSubscription? _sub;
  bool playing = false;
  bool _closed = false;

  Future<void> start() async {
    try {
      await renderer.initialize();
      final c = AgentClient(endpoint);
      _client = c;
      await c.connect();
      if (_closed) return c.close();
      _sub = c.messages.listen(_onMessage);
      c.send({'type': 'watch', 'host': hostId, 'device': deviceId, 'quality': '360', 'fps': fps, 'thumb': true});
    } catch (_) {
      close();
    }
  }

  Future<void> _onMessage(Map<String, dynamic> m) async {
    switch (m['type']) {
      case 'offer':
        try {
          await _answer(m['sdp'] as String);
        } catch (_) {
          close();
        }
      case 'closed':
      case 'error':
      case 'disconnected':
        close();
    }
  }

  Future<void> _answer(String sdp) async {
    await _pc?.close();
    final pc = await createPeerConnection({
      'sdpSemantics': 'unified-plan',
      'iceServers': [
        {'urls': 'stun:stun.l.google.com:19302'},
      ],
    });
    if (_closed) return pc.close();
    _pc = pc;
    pc.onTrack = (e) {
      if (e.track.kind != 'video' || _closed) return;
      renderer.srcObject = e.streams.isNotEmpty ? e.streams.first : null;
    };
    // 有第一張畫面才蓋到截圖上
    renderer.onFirstFrameRendered = () {
      if (_closed) return;
      playing = true;
      onChange();
    };
    pc.onConnectionState = (s) {
      if (s == RTCPeerConnectionState.RTCPeerConnectionStateFailed) close();
    };
    final gathered = Completer<void>();
    pc.onIceGatheringState = (s) {
      if (s == RTCIceGatheringState.RTCIceGatheringStateComplete && !gathered.isCompleted) gathered.complete();
    };
    await pc.setRemoteDescription(RTCSessionDescription(sdp, 'offer'));
    final answer = await pc.createAnswer({});
    await pc.setLocalDescription(answer);
    await gathered.future.timeout(const Duration(seconds: 2), onTimeout: () {});
    final local = await pc.getLocalDescription();
    _client?.send({'type': 'answer', 'sdp': local?.sdp ?? answer.sdp});
  }

  void close() {
    if (_closed) return;
    _closed = true;
    final was = playing;
    playing = false;
    _sub?.cancel();
    _client?.close();
    _pc?.close();
    renderer.srcObject = null;
    // 等畫面不再用到這個 renderer 再釋放
    Future.delayed(const Duration(milliseconds: 500), renderer.dispose);
    if (was) onChange();
  }

  bool get closed => _closed;
}
