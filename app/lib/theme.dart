import 'package:flutter/material.dart';

import 'l10n.dart';

/// 白底藍灰（白天）與深灰藍（黑夜）兩套顏色，和電腦控制台一樣。
class Palette {
  const Palette._({
    required this.bg,
    required this.surface,
    required this.line,
    required this.control,
    required this.thumb,
    required this.text,
    required this.text2,
    required this.text3,
    required this.accent,
    required this.live,
    required this.warn,
    required this.overlay,
  });

  final Color bg, surface, line, control, thumb, text, text2, text3, accent, live, warn, overlay;

  static const light = Palette._(
    bg: Color(0xFFFFFFFF),
    surface: Color(0xFFF7F8FA),
    line: Color(0xFFE3E5E8),
    control: Color(0xFFD9DCE1),
    thumb: Color(0xFFF0F2F5),
    text: Color(0xFF1A1D21),
    text2: Color(0xFF5F6670),
    text3: Color(0xFF8A9099),
    accent: Color(0xFF1D5BD8),
    live: Color(0xFF1F9D55),
    warn: Color(0xFFA86A00),
    overlay: Color(0xF0FFFFFF),
  );

  static const dark = Palette._(
    bg: Color(0xFF16181C),
    surface: Color(0xFF1B1E23),
    line: Color(0xFF2C3036),
    control: Color(0xFF353A41),
    thumb: Color(0xFF1F2227),
    text: Color(0xFFE8EAED),
    text2: Color(0xFFA0A6AF),
    text3: Color(0xFF7D838C),
    accent: Color(0xFF3B76E8),
    live: Color(0xFF3DBE74),
    warn: Color(0xFFE0A93E),
    overlay: Color(0xDC16181C),
  );

  static Palette of(BuildContext context) => Theme.of(context).brightness == Brightness.dark ? dark : light;

  ThemeData theme(Brightness b) {
    final scheme = ColorScheme.fromSeed(seedColor: accent, brightness: b).copyWith(
      primary: accent,
      onPrimary: Colors.white,
      surface: bg,
      onSurface: text,
      onSurfaceVariant: text2,
      outline: control,
      outlineVariant: line,
      surfaceContainerLowest: bg,
      surfaceContainerLow: surface,
      surfaceContainer: surface,
      surfaceContainerHigh: surface,
      surfaceContainerHighest: thumb,
    );
    final r6 = RoundedRectangleBorder(borderRadius: BorderRadius.circular(6));
    return ThemeData(
      useMaterial3: true,
      brightness: b,
      // 英文、數字用 Google Sans，中文用思源黑體（兩個都放在 App 裡，離線也一樣）
      fontFamily: 'Google Sans',
      fontFamilyFallback: const ['Noto Sans TC'],
      colorScheme: scheme,
      scaffoldBackgroundColor: bg,
      dividerColor: line,
      splashFactory: InkRipple.splashFactory,
      appBarTheme: AppBarTheme(backgroundColor: bg, foregroundColor: text, surfaceTintColor: Colors.transparent, elevation: 0),
      filledButtonTheme: FilledButtonThemeData(style: FilledButton.styleFrom(backgroundColor: accent, foregroundColor: Colors.white, shape: r6)),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          foregroundColor: accent,
          side: BorderSide(color: control),
          shape: r6,
          minimumSize: const Size(64, 36),
          padding: const EdgeInsets.symmetric(horizontal: 16),
          textStyle: const TextStyle(fontFamily: 'Google Sans', fontFamilyFallback: ['Noto Sans TC'], fontSize: 13, fontWeight: FontWeight.w600),
        ),
      ),
      textButtonTheme: TextButtonThemeData(style: TextButton.styleFrom(foregroundColor: accent, shape: r6)),
      navigationBarTheme: NavigationBarThemeData(
        backgroundColor: bg,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        height: 64,
        indicatorColor: accent.withValues(alpha: .14),
        iconTheme: WidgetStateProperty.resolveWith((s) => IconThemeData(size: 24, color: s.contains(WidgetState.selected) ? accent : text2)),
        labelTextStyle: WidgetStateProperty.resolveWith((s) => TextStyle(
              fontFamily: 'Google Sans',
              fontFamilyFallback: const ['Noto Sans TC'],
              fontSize: 12,
              color: s.contains(WidgetState.selected) ? accent : text2,
              fontWeight: s.contains(WidgetState.selected) ? FontWeight.w600 : FontWeight.w400,
            )),
      ),
      dialogTheme: DialogThemeData(backgroundColor: bg, surfaceTintColor: Colors.transparent, shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10))),
      bottomSheetTheme: BottomSheetThemeData(
        backgroundColor: bg,
        surfaceTintColor: Colors.transparent,
        shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(12))),
      ),
      popupMenuTheme: PopupMenuThemeData(
        color: bg,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8), side: BorderSide(color: line)),
      ),
      inputDecorationTheme: InputDecorationTheme(
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: BorderSide(color: control)),
        enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(6), borderSide: BorderSide(color: control)),
      ),
      progressIndicatorTheme: ProgressIndicatorThemeData(color: accent, linearTrackColor: line),
      snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating),
    );
  }
}

/// 電腦螢幕（desktop、desktop:螢幕編號）或單一視窗（win:視窗代碼）：用滑鼠鍵盤操作的畫面。
bool isDesktopLikeId(String id) => id == 'desktop' || RegExp(r'^(desktop:\d{1,2}|win:\d{1,20}|app:.+)$').hasMatch(id);

/// 雷電的產品名稱改成「雷電 9」「雷電 14」這種好讀的寫法。
String prettyProduct(String p) {
  if (p == 'desktop') return tr('電腦螢幕', 'Computer screen');
  final m = RegExp(r'^LDPlayer(\d+)', caseSensitive: false).firstMatch(p);
  return m != null ? tr('雷電 ${m.group(1)}', 'LDPlayer ${m.group(1)}') : p;
}
