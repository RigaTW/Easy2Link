import 'dart:async';
import 'dart:convert';
import 'dart:ffi' show Abi;
import 'dart:io';

import 'package:crypto/crypto.dart' show sha256;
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

/// 有比手機新的 App：從自己的電腦（在家裡的 Wi-Fi）或 GitHub 下載。
class AppUpdate {
  AppUpdate({required this.versionName, required this.versionCode, required this.size, required this.urls, this.headers = const {}, this.sha256Hex, this.github = false, this.lan = false});
  final String versionName;
  final int versionCode;
  final int size;

  /// 下載網址（電腦可能有好幾個位址，一個個試）
  final List<Uri> urls;
  final Map<String, String> headers;

  /// GitHub 的更新清單裡有；從電腦下載時沒有
  final String? sha256Hex;
  final bool github;

  /// 在家裡（區網），可以從電腦下載
  final bool lan;

  bool get canDownload => github || lan;

  static const githubBase = 'https://github.com/RigaTW/Easy2Link/releases';

  static Future<AppUpdate?> fromHello(AgentClient c) async {
    final app = c.hello['app'];
    if (app is! Map || !Platform.isAndroid) return null;
    final code = (app['versionCode'] as num?)?.toInt() ?? 0;
    final mine = await Native.appVersion();
    if (mine.code == 0 || code <= mine.code) return null;
    final ep = c.endpoint;
    return AppUpdate(
      versionName: app['versionName'] as String? ?? '',
      versionCode: code,
      size: (app['size'] as num?)?.toInt() ?? 0,
      urls: [for (final host in ep.addresses) Uri(scheme: 'http', host: host, port: ep.port, path: '/update/${app['file'] ?? ''}')],
      headers: {'x-easy2link-token': ep.secret ?? ''},
      lan: c.via == 'lan',
    );
  }

  /// 到 GitHub 看有沒有新版（不用綁定電腦，在外面也可以）。已經是最新版回傳 null，連不到會丟出錯誤。
  static Future<AppUpdate?> fromGitHub() async {
    // 發布的 APK 只有 arm64 版
    if (!Platform.isAndroid || Abi.current() != Abi.androidArm64) return null;
    final mine = await Native.appVersion();
    if (mine.code == 0) return null;
    return checkGitHub(mine.code);
  }

  static Future<AppUpdate?> checkGitHub(int mineCode, {String base = githubBase}) async {
    final http = HttpClient()..connectionTimeout = const Duration(seconds: 10);
    try {
      final res = await (await http.getUrl(Uri.parse('$base/latest/download/manifest.json'))).close().timeout(const Duration(seconds: 15));
      if (res.statusCode != 200) throw AgentException('HTTP ${res.statusCode}');
      final text = await res.transform(utf8.decoder).join().timeout(const Duration(seconds: 15));
      return parseManifest(text, mineCode, base: base);
    } finally {
      http.close(force: true);
    }
  }

  /// 讀 GitHub 上的更新清單（windows/sign-manifest.mjs 產生的）。
  static AppUpdate? parseManifest(String text, int mineCode, {String base = githubBase}) {
    final body = jsonDecode((jsonDecode(text) as Map)['body'] as String) as Map;
    final app = body['app'];
    final version = '${body['version'] ?? ''}';
    if (app is! Map || !RegExp(r'^\d+(\.\d+)+$').hasMatch(version)) return null;
    final code = (app['versionCode'] as num?)?.toInt() ?? 0;
    if (code <= mineCode) return null;
    for (final e in (body['files'] as Map).entries) {
      final f = e.value as Map;
      if (f['platform'] != 'android') continue;
      final sha = '${f['sha256'] ?? ''}'.toLowerCase();
      if (!RegExp(r'^[0-9a-f]{64}$').hasMatch(sha)) return null;
      return AppUpdate(
        versionName: '${app['versionName'] ?? ''}',
        versionCode: code,
        size: (f['size'] as num?)?.toInt() ?? 0,
        urls: [Uri.parse('$base/download/v$version/${Uri.encodeComponent('${e.key}')}')],
        sha256Hex: sha,
        github: true,
      );
    }
    return null;
  }

  /// 電腦和 GitHub 都有新版時選哪個：能下載的優先，再來是比較新的；一樣新就從電腦下載（比較快、不用流量）。
  static AppUpdate? best(AppUpdate? pc, AppUpdate? gh) {
    if (pc == null || gh == null) return pc ?? gh;
    return pc.lan && pc.versionCode >= gh.versionCode ? pc : gh;
  }

  /// 下載 APK，回報進度（0～1）。
  Future<String> download(void Function(double) progress) async {
    final cache = await Native._call<String>('cacheDir');
    if (cache == null) throw AgentException(tr('無法存放下載的檔案', "Can't save the download"));
    return downloadTo(Directory('$cache/updates'), progress);
  }

  Future<String> downloadTo(Directory dir, void Function(double) progress) async {
    await dir.create(recursive: true);
    final out = File('${dir.path}/Easy2Link-$versionCode.apk');
    // 上次已經下載好（例如剛去開「安裝不明應用程式」的權限）就不用再下載一次
    if (sha256Hex != null && await out.exists() && await _problem(out) == null) return out.path;
    await for (final f in dir.list()) {
      if (f is File) await f.delete().catchError((_) => f);
    }
    Object? lastErr;
    for (final url in urls) {
      final http = HttpClient()..connectionTimeout = Duration(seconds: github ? 15 : 5);
      try {
        final req = await http.getUrl(url);
        headers.forEach(req.headers.set);
        final res = await req.close().timeout(const Duration(seconds: 30));
        if (res.statusCode != 200) throw 'HTTP ${res.statusCode}';
        final total = res.contentLength > 0 ? res.contentLength : size;
        final sink = out.openWrite();
        var got = 0;
        try {
          await for (final chunk in res.timeout(const Duration(seconds: 30))) {
            sink.add(chunk);
            got += chunk.length;
            if (total > 0) progress((got / total).clamp(0, 1));
          }
        } finally {
          await sink.close();
        }
        final bad = await _problem(out);
        if (bad != null) throw bad;
        return out.path;
      } catch (e) {
        lastErr = e is TimeoutException ? tr('網路太久沒有回應', 'The network stopped responding') : e;
        if (await out.exists()) await out.delete().catchError((_) => out);
      } finally {
        http.close(force: true);
      }
    }
    throw AgentException(tr('下載失敗：${lastErr ?? '連不到電腦'}', "Download failed: ${lastErr ?? "can't reach the computer"}"));
  }

  /// 檔案大小、SHA-256 和清單不符時回傳原因。簽章由 Android 安裝時檢查（和已安裝的 App 不同就裝不上）。
  Future<String?> _problem(File f) async {
    if (size > 0 && await f.length() != size) return tr('檔案不完整', 'The file is incomplete');
    if (sha256Hex != null && '${await sha256.bind(f.openRead()).first}' != sha256Hex) return tr('檔案內容不符', "The file doesn't match the release");
    return null;
  }
}
