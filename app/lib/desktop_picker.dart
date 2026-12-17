import 'package:flutter/material.dart';

import 'agent_client.dart';
import 'l10n.dart';

/// 電腦螢幕：選要看的螢幕（有好幾個時）或個別視窗。
/// 回傳（裝置代碼, 顯示名稱）；讀取清單失敗會丟出例外。
/// [client] 要已經連上；[current] 是目前正在看的，會打勾。
Future<(String, String)?> pickDesktopTarget(
  BuildContext context,
  AgentClient client, {
  required String hostId,
  required String hostName,
  String desktopName = '電腦螢幕',
  String? current,
}) async {
  final r = await Future.wait([
    client.request({'type': 'monitorList', 'host': hostId}, 'monitors').catchError((_) => <String, dynamic>{}),
    client.request({'type': 'windowList', 'host': hostId}, 'windows'),
  ]);
  final monitors = (r[0]['monitors'] as List?) ?? [];
  final windows = (r[1]['windows'] as List?) ?? [];
  if (!context.mounted) return null;
  Widget? mark(String id) => id == current ? const Icon(Icons.check) : null;
  return showModalBottomSheet<(String, String)>(
    context: context,
    isScrollControlled: true,
    builder: (c) => SafeArea(
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: MediaQuery.of(c).size.height * 0.8),
        child: ListView(shrinkWrap: true, children: [
          ListTile(title: Text(hostName, style: const TextStyle(fontWeight: FontWeight.w700)), subtitle: Text(tr('選要看的螢幕或視窗', 'Choose a screen or window to watch'))),
          if (monitors.length < 2)
            ListTile(
              leading: const Icon(Icons.desktop_windows_outlined),
              title: Text(tr('整個螢幕', 'Whole screen')),
              trailing: mark('desktop'),
              onTap: () => Navigator.pop(c, ('desktop', desktopName)),
            ),
          if (monitors.length >= 2)
            for (final m in monitors)
              ListTile(
                leading: const Icon(Icons.desktop_windows_outlined),
                title: Text(tr('螢幕 ${(m['index'] as num) + 1}${m['primary'] == true ? '（主螢幕）' : ''}', 'Screen ${(m['index'] as num) + 1}${m['primary'] == true ? ' (main)' : ''}')),
                subtitle: Text('${m['width']}×${m['height']}'),
                trailing: mark(m['id'] as String) ?? (m['primary'] == true ? mark('desktop') : null),
                onTap: () => Navigator.pop(c, (m['id'] as String, tr('電腦螢幕 ${(m['index'] as num) + 1}', 'Computer screen ${(m['index'] as num) + 1}'))),
              ),
          const Divider(height: 1),
          ListTile(dense: true, title: Text(tr('個別視窗（被擋住也看得到，只傳那個程式的聲音）', "Single windows (visible even when covered; only that program's audio)"))),
          for (final w in windows)
            ListTile(
              leading: const Icon(Icons.web_asset_outlined),
              title: Text('${w['title']}', maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: Text(tr('${w['exe']}${w['minimized'] == true ? ' · 縮到最小' : ''}${w['elevated'] == true ? ' · 系統管理員權限' : ''}',
                  '${w['exe']}${w['minimized'] == true ? ' · minimized' : ''}${w['elevated'] == true ? ' · administrator' : ''}')),
              trailing: mark(w['id'] as String),
              onTap: () => Navigator.pop(c, (w['id'] as String, '${w['title']}')),
            ),
          if (windows.isEmpty) ListTile(title: Text(tr('沒有可以觀看的視窗', 'No windows to watch'))),
        ]),
      ),
    ),
  );
}
