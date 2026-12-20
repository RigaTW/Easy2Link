import 'dart:convert';

import 'package:flutter/foundation.dart';

import 'agent_client.dart';
import 'l10n.dart';
import 'prefs.dart';

/// 掃描到的連結：綁定自己的群組，或是朋友分享的模擬器。
sealed class EmuLink {
  static EmuLink? parse(String raw) {
    final uri = Uri.tryParse(raw.trim());
    if (uri == null || !const ['easy2link', 'emuremote'].contains(uri.scheme)) return null;
    final hosts = (uri.queryParameters['h'] ?? '').split(',').where((s) => s.isNotEmpty).toList();
    final port = int.tryParse(uri.queryParameters['p'] ?? '') ?? 8780;
    // n＝電腦的網路身分（Nostr 公鑰），在外面時用來找到電腦
    final npubs = (uri.queryParameters['n'] ?? '').split(',').where((s) => RegExp(r'^[0-9a-f]{64}$').hasMatch(s)).toList();
    if (uri.host == 'friend' && RegExp(r'^[0-9a-f]{64}$').hasMatch(uri.queryParameters['g'] ?? '') && npubs.isNotEmpty) {
      return FriendLink(raw.trim(), uri.queryParameters['name'] ?? '');
    }
    if (hosts.isEmpty && npubs.isEmpty) return null;
    if (uri.host == 'pair' && (uri.queryParameters['c'] ?? '').length == 6) {
      return PairLink(hosts, port, uri.queryParameters['c']!, npubs);
    }
    if (uri.host == 'guest' && (uri.queryParameters['t'] ?? '').isNotEmpty) {
      return GuestLink(hosts, port, uri.queryParameters['t']!, npubs);
    }
    return null;
  }
}

class PairLink extends EmuLink {
  PairLink(this.hosts, this.port, this.code, [this.npubs = const []]);
  final List<String> hosts;
  final int port;
  final String code;
  final List<String> npubs;
}

/// 朋友的好友碼：交給自己的電腦去加好友（手機本身不保存好友）。
class FriendLink extends EmuLink {
  FriendLink(this.raw, this.name);
  final String raw;
  final String name;
}

class GuestLink extends EmuLink {
  GuestLink(this.hosts, this.port, this.token, [this.npubs = const []]);
  final List<String> hosts;
  final int port;
  final String token;
  final List<String> npubs;
}

class SavedGuest {
  SavedGuest({required this.endpoint, required this.deviceId, required this.deviceName, required this.mode, required this.hostName});

  factory SavedGuest.fromJson(Map<String, dynamic> j) => SavedGuest(
        endpoint: Endpoint.fromJson(j['endpoint'] as Map<String, dynamic>),
        deviceId: j['deviceId'] as String? ?? '',
        deviceName: j['deviceName'] as String? ?? '',
        mode: j['mode'] as String? ?? 'view',
        hostName: j['hostName'] as String? ?? '',
      );

  final Endpoint endpoint;
  final String deviceId;
  final String deviceName;
  final String mode;
  final String hostName;

  Map<String, dynamic> toJson() => {
        'endpoint': endpoint.toJson(),
        'deviceId': deviceId,
        'deviceName': deviceName,
        'mode': mode,
        'hostName': hostName,
      };
}

class Store {
  Endpoint? member;
  String groupName = '';
  List<SavedGuest> guests = [];
  String quality = '720';
  int fps = 30;
  /// 外觀：system＝跟隨手機、light＝白天、dark＝黑夜
  final theme = ValueNotifier<String>('system');

  Future<void> saveTheme(String t) async {
    theme.value = t;
    await Prefs.set('theme', t);
  }

  /// 介面語言：system＝跟隨手機、zh＝中文、en＝English
  final lang = ValueNotifier<String>('system');

  /// 在畫出第一個畫面之前讀，才不會先閃一下別的語言
  Future<void> loadLang() async {
    final l = await Prefs.get('lang');
    if (l == 'zh' || l == 'en') lang.value = appLang = l!;
  }

  Future<void> saveLang(String l) async {
    appLang = l;
    lang.value = l;
    await Prefs.set('lang', l);
  }

  Future<void> load() async {
    final m = await Prefs.get('member');
    if (m != null && m.isNotEmpty) {
      final j = jsonDecode(m) as Map<String, dynamic>;
      member = Endpoint.fromJson(j['endpoint'] as Map<String, dynamic>);
      groupName = j['groupName'] as String? ?? '';
    }
    final g = await Prefs.get('guests');
    if (g != null && g.isNotEmpty) {
      guests = (jsonDecode(g) as List).map((e) => SavedGuest.fromJson(e as Map<String, dynamic>)).toList();
    }
    quality = await Prefs.get('quality') ?? '720';
    fps = int.tryParse(await Prefs.get('fps') ?? '') ?? 30;
    final t = await Prefs.get('theme');
    if (t == 'light' || t == 'dark') theme.value = t!;
  }

  Future<void> saveMember(Endpoint? e, String name) async {
    member = e;
    groupName = name;
    await Prefs.set('member', e == null ? '' : jsonEncode({'endpoint': e.toJson(), 'groupName': name}));
  }

  Future<void> saveGuests() => Prefs.set('guests', jsonEncode(guests.map((g) => g.toJson()).toList()));

  Future<void> saveQuality(String q, int f) async {
    quality = q;
    fps = f;
    await Prefs.set('quality', q);
    await Prefs.set('fps', '$f');
  }
}

final store = Store();
