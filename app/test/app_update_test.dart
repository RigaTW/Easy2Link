import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:emu_remote/native.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final apk = List<int>.generate(300000, (i) => (i * 7) & 255);
  final sha = '${sha256.convert(apk)}';
  String manifest({int code = 2031, String? hash, int? size}) => jsonEncode({
        'body': jsonEncode({
          'version': '9.9.9',
          'app': {'versionName': '1.99.0', 'versionCode': code},
          'files': {
            'payload.zip': {'platform': 'win32', 'size': 1, 'sha256': '0' * 64},
            'Easy2Link-arm64.apk': {'platform': 'android', 'size': size ?? apk.length, 'sha256': hash ?? sha},
          },
        }),
        'sig': 'x',
      });
  late HttpServer server;
  late String base;
  late Directory dir;
  late String text;
  var downloads = 0;

  setUp(() async {
    downloads = 0;
    text = manifest();
    dir = await Directory.systemTemp.createTemp('e2l-upd');
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    base = 'http://127.0.0.1:${server.port}/releases';
    server.listen((r) async {
      final p = r.uri.path;
      if (p == '/releases/latest/download/manifest.json') {
        // 跟 GitHub 一樣先轉址
        await r.response.redirect(Uri.parse('$base/download/v9.9.9/manifest.json'));
        return;
      }
      if (p == '/releases/download/v9.9.9/manifest.json') {
        r.response.write(text);
      } else if (p == '/releases/download/v9.9.9/Easy2Link-arm64.apk') {
        downloads++;
        r.response.add(apk);
      } else {
        r.response.statusCode = 404;
      }
      await r.response.close();
    });
  });
  tearDown(() async {
    await server.close(force: true);
    await dir.delete(recursive: true);
  });

  test('有新版：找到、下載、內容正確，第二次不重新下載', () async {
    final u = (await AppUpdate.checkGitHub(2030, base: base))!;
    expect(u.versionName, '1.99.0');
    expect(u.canDownload, isTrue);
    var last = 0.0;
    final path = await u.downloadTo(dir, (v) => last = v);
    expect(last, 1.0);
    expect(await File(path).readAsBytes(), apk);
    await u.downloadTo(dir, (_) {});
    expect(downloads, 1);
  });

  test('一樣或比較舊：不提示', () async {
    expect(await AppUpdate.checkGitHub(2031, base: base), isNull);
    expect(await AppUpdate.checkGitHub(2040, base: base), isNull);
  });

  test('內容或大小不符：不安裝、不留檔案', () async {
    for (final t in [manifest(hash: 'a' * 64), manifest(size: 5)]) {
      text = t;
      final u = (await AppUpdate.checkGitHub(2030, base: base))!;
      await expectLater(u.downloadTo(dir, (_) {}), throwsA(anything));
      expect(await dir.list().isEmpty, isTrue);
    }
  });

  test('電腦和 GitHub 都有新版時的選擇', () {
    AppUpdate mk(int code, {bool lan = false, bool gh = false}) => AppUpdate(versionName: '', versionCode: code, size: 0, urls: const [], lan: lan, github: gh);
    final gh = mk(5, gh: true);
    final same = mk(5, lan: true), older = mk(4, lan: true), away = mk(6);
    expect(AppUpdate.best(same, gh), same);
    expect(AppUpdate.best(older, gh), gh);
    expect(AppUpdate.best(away, gh), gh);
    expect(AppUpdate.best(null, gh), gh);
    expect(AppUpdate.best(away, null), away);
    expect(AppUpdate.best(null, null), isNull);
  });
}
