import 'package:flutter/services.dart';

/// 簡單的設定儲存（Android SharedPreferences / iOS UserDefaults）。
class Prefs {
  static const _ch = MethodChannel('emu_remote/prefs');

  static Future<String?> get(String key) async {
    try {
      return await _ch.invokeMethod<String>('get', {'key': key});
    } catch (_) {
      return null;
    }
  }

  static Future<void> set(String key, String value) async {
    try {
      await _ch.invokeMethod('set', {'key': key, 'value': value});
    } catch (_) {}
  }

  /// 用瀏覽器打開網址（只接受 https）。
  static Future<bool> openUrl(String url) async {
    try {
      return await _ch.invokeMethod<bool>('openUrl', {'url': url}) ?? false;
    } catch (_) {
      return false;
    }
  }

  /// iOS 的版本號（Android 在 Native.appVersion）。
  static Future<Map?> iosVersion() async {
    try {
      return await _ch.invokeMethod<Map>('appVersion');
    } catch (_) {
      return null;
    }
  }

  /// 觀看畫面時讓手機螢幕保持亮著（放在同一個通道，Android 與 iOS 都有）。
  static Future<void> keepScreenOn(bool on) async {
    try {
      await _ch.invokeMethod('keepScreenOn', {'on': on});
    } catch (_) {}
  }
}
