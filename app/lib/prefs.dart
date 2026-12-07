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
}
