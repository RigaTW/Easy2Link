// 設定頁的語言選項：換了馬上生效（包含 const 的元件）、會存起來、下次啟動會讀回來
import 'dart:ui' show PlatformDispatcher;

import 'package:emu_remote/l10n.dart';
import 'package:emu_remote/settings_page.dart';
import 'package:emu_remote/store.dart';
import 'package:emu_remote/theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

class _ConstLabel extends StatelessWidget {
  const _ConstLabel();
  @override
  Widget build(BuildContext context) => Text(tr('固定文字', 'Fixed text'));
}

void main() {
  testWidgets('切換語言', (t) async {
    final saved = <String, String>{};
    final m = t.binding.defaultBinaryMessenger;
    m.setMockMethodCallHandler(const MethodChannel('emu_remote/prefs'), (c) async {
      final a = c.arguments as Map;
      if (c.method == 'set') saved[a['key'] as String] = a['value'] as String;
      return c.method == 'get' ? saved[a['key']] : null;
    });
    m.setMockMethodCallHandler(const MethodChannel('emu_remote/native'), (c) async {
      return null;
    });
    t.view.physicalSize = const Size(1200, 6000);
    t.view.devicePixelRatio = 2;
    addTearDown(t.view.reset);
    addTearDown(() => appLang = 'system');

    // 從中文開始（測試機器的系統語言不一定是中文）
    await store.saveLang('zh');

    await t.pumpWidget(MaterialApp(
      theme: Palette.light.theme(Brightness.light),
      home: Scaffold(
        body: Column(children: [
          const _ConstLabel(),
          Expanded(
            child: SettingsPage(
              active: true,
              hostCount: 0,
              update: null,
              updateProgress: null,
              onScan: () {},
              onPairCode: () {},
              onUnbind: () {},
              onInstall: () {},
              onUpdateFound: (_, __) {},
            ),
          ),
        ]),
      ),
    ));
    await t.pumpAndSettle();

    Future<void> choose(String row, String item) async {
      await t.tap(find.text(row));
      await t.pumpAndSettle();
      await t.tap(find.text(item).last);
      await t.pumpAndSettle();
    }

    await choose('語言（Language）', 'English');
    expect(saved['lang'], 'en');
    expect(find.text('Settings'), findsOneWidget);
    expect(find.text('Fixed text'), findsOneWidget);
    expect(find.text('設定'), findsNothing);

    // 下次啟動：讀回存的語言
    appLang = 'system';
    store.lang.value = 'system';
    await store.loadLang();
    expect(store.lang.value, 'en');
    expect(isZh, isFalse);

    await choose('Language（語言）', '中文');
    expect(saved['lang'], 'zh');
    expect(find.text('設定'), findsOneWidget);
    expect(find.text('固定文字'), findsOneWidget);

    await choose('語言（Language）', '跟隨手機');
    expect(saved['lang'], 'system');
    expect(appLang, 'system');
    expect(isZh, PlatformDispatcher.instance.locale.languageCode == 'zh'); // 跟著系統
  });
}
