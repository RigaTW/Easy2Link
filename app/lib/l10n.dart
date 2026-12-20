import 'dart:convert';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/services.dart' show rootBundle;

/// 設定裡選的語言：system＝跟隨手機、zh＝中文、en＝English（存在 Prefs 的 lang，Android 的通知也會讀）
String appLang = 'system';

/// 沒有選語言時跟隨手機系統：中文（任何地區）顯示原本的中文，其他語言一律顯示英文。
bool get isZh => appLang == 'system' ? PlatformDispatcher.instance.locale.languageCode == 'zh' : appLang == 'zh';

/// App 自己的文字：tr('裝置', 'Devices')
String tr(String zh, String en) => isZh ? zh : en;

/// 電腦送來的中文訊息（錯誤、進度、通知、預設名稱）翻成英文。
/// 對照表 assets/msgs.en.json 和電腦端、網頁共用：{1} {2}… 代表任意文字，會再翻一次。
List<(RegExp, String)>? _catalog;
final _ph = RegExp(r'\{(\d+)\}');

/// 啟動時讀一次對照表（讀不到就不翻，顯示原文）
Future<void> loadServerMessages() async {
  try {
    final j = jsonDecode(await rootBundle.loadString('assets/msgs.en.json')) as Map<String, dynamic>;
    _catalog = [
      for (final e in (j['msgs'] as List))
        if (e is List && e.length >= 2) (_compile(e[0] as String), e[1] as String),
    ];
  } catch (_) {}
}

RegExp _compile(String pat) {
  final b = StringBuffer('^');
  final seen = <String>{};
  var i = 0;
  for (final m in _ph.allMatches(pat)) {
    b.write(RegExp.escape(pat.substring(i, m.start)));
    final n = m.group(1)!;
    // 同一個編號出現第二次：要和第一次是同樣的文字
    b.write(seen.add(n) ? '(?<p$n>[\\s\\S]*?)' : '\\k<p$n>');
    i = m.end;
  }
  b.write(RegExp.escape(pat.substring(i)));
  b.write(r'$');
  return RegExp(b.toString());
}

String trServer(String s) => isZh ? s : _trServer(s, 0);

String? trServerOrNull(String? s) => s == null ? null : trServer(s);

String _trServer(String s, int depth) {
  final cat = _catalog;
  if (cat == null || s.isEmpty || depth > 4) return s;
  if (s.contains('\n')) return s.split('\n').map((l) => _trServer(l, depth)).join('\n');
  // 對照表的每一句都有中文或全形符號，沒有的就不用比對
  if (!s.codeUnits.any((c) => c >= 0x2E80)) return s;
  for (final (re, en) in cat) {
    final m = re.firstMatch(s);
    if (m == null) continue;
    final names = m.groupNames.toSet();
    return en.replaceAllMapped(_ph, (x) {
      final name = 'p${x[1]}';
      return names.contains(name) ? _trServer(m.namedGroup(name) ?? '', depth + 1) : x[0]!;
    });
  }
  return s;
}
