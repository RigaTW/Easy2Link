import 'dart:io';

import 'package:flutter/services.dart';

import 'agent_client.dart';
import 'l10n.dart';
import 'prefs.dart';

/// Android 原生功能：掛機通知的背景服務、App 版本與更新安裝。
class Native {
  static const _ch = MethodChannel('emu_remote/native');

  static Future<T?> _call<T>(String m, [Map<String, dynamic>? a]) async {
    if (!Platform.isAndroid) return null;
    try {
      return await _ch.invokeMethod<T>(m, a);
    } catch (_) {
      return null;
    }
  }

  static Future<({int code, String name})> appVersion() async {
    final r = Platform.isIOS ? await Prefs.iosVersion() : await _call<Map>('appVersion');
    return (code: (r?['versionCode'] as num?)?.toInt() ?? 0, name: r?['versionName'] as String? ?? '');
  }

  static Future<AlertsState> alertsState() async {
    final r = await _call<Map>('alertsState') ?? {};
    return AlertsState(
      on: r['on'] == true,
      running: r['running'] == true,
      notifAllowed: r['notifAllowed'] != false,
      batteryFree: r['batteryFree'] == true,
    );
  }

  static Future<void> alertsStart() => _call('alertsStart');
  static Future<void> alertsStop() => _call('alertsStop');
  static Future<void> alertsRestart() => _call('alertsRestart');
  static Future<void> askNotifPermission() => _call('askNotifPermission');
  static Future<void> openNotifSettings() => _call('openNotifSettings');

  /// App 開著時點了通知：馬上通知畫面（內容再用 [takeLaunchAlert] 拿）。
  static void onAlertTapped(void Function()? f) {
    _ch.setMethodCallHandler(f == null
        ? null
        : (c) async {
            if (c.method == 'alertTapped') f();
          });
  }

  static Future<void> askBatteryFree() => _call('askBatteryFree');

  /// 從通知點進 App 時，通知是哪一台模擬器的（只會拿到一次）。
  static Future<Map<String, String>?> takeLaunchAlert() async {
    final r = await _call<Map>('takeLaunchAlert');
    return r?.map((k, v) => MapEntry(k as String, '$v'));
  }

  /// 回傳 ok＝已開啟安裝畫面；permission＝要先允許「安裝不明應用程式」。
  static Future<String?> installApk(String path) => _call<String>('installApk', {'path': path});
}

class AlertsState {
  AlertsState({required this.on, required this.running, required this.notifAllowed, required this.batteryFree});
  final bool on;
  final bool running;
  final bool notifAllowed;
  final bool batteryFree;
}

/// 電腦上有比手機新的 App。
class AppUpdate {
  AppUpdate({required this.versionName, required this.versionCode, required this.file, required this.size, required this.endpoint, required this.lan});
  final String versionName;
  final int versionCode;
  final String file;
  final int size;
  final Endpoint endpoint;
  /// 在家裡（區網）才能下載；在外面只提示
  final bool lan;

  static Future<AppUpdate?> fromHello(AgentClient c) async {
    final app = c.hello['app'];
    if (app is! Map || !Platform.isAndroid) return null;
    final code = (app['versionCode'] as num?)?.toInt() ?? 0;
    final mine = await Native.appVersion();
    if (mine.code == 0 || code <= mine.code) return null;
    return AppUpdate(
      versionName: app['versionName'] as String? ?? '',
      versionCode: code,
      file: app['file'] as String? ?? '',
      size: (app['size'] as num?)?.toInt() ?? 0,
      endpoint: c.endpoint,
      lan: c.via == 'lan',
    );
  }

  /// 從電腦下載 APK，回報進度（0～1）。
  Future<String> download(void Function(double) progress) async {
    final cache = await Native._call<String>('cacheDir');
    if (cache == null) throw AgentException(tr('無法存放下載的檔案', "Can't save the download"));
    final base = Directory('$cache/updates');
    await base.create(recursive: true);
    final out = File('${base.path}/Easy2Link-$versionName.apk');
    Object? lastErr;
    for (final host in endpoint.addresses) {
      final http = HttpClient()..connectionTimeout = const Duration(seconds: 5);
      try {
        final req = await http.getUrl(Uri(scheme: 'http', host: host, port: endpoint.port, path: '/update/$file'));
        req.headers.set('x-easy2link-token', endpoint.secret ?? '');
        final res = await req.close();
        if (res.statusCode != 200) throw 'HTTP ${res.statusCode}';
        final total = res.contentLength > 0 ? res.contentLength : size;
        final sink = out.openWrite();
        var got = 0;
        await for (final chunk in res) {
          sink.add(chunk);
          got += chunk.length;
          if (total > 0) progress(got / total);
        }
        await sink.close();
        if (size > 0 && await out.length() != size) throw tr('檔案不完整', 'The file is incomplete');
        return out.path;
      } catch (e) {
        lastErr = e;
      } finally {
        http.close(force: true);
      }
    }
    throw AgentException(tr('下載失敗：${lastErr ?? '連不到電腦'}', "Download failed: ${lastErr ?? "can't reach the computer"}"));
  }
}
