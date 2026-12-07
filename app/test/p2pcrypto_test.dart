// 確認手機端的密碼學與電腦端（Node / OpenSSL）輸出完全一致。
import 'dart:typed_data';

import 'package:emu_remote/p2pcrypto.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('BIP-340 官方測試向量', () {
    expect(publicKey('0000000000000000000000000000000000000000000000000000000000000003').toUpperCase(),
        'F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9');
    final sig0 = schnorrSign(Uint8List(32), '0000000000000000000000000000000000000000000000000000000000000003', Uint8List(32));
    expect(hexOf(sig0).toUpperCase(),
        'E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0');
    final aux1 = Uint8List(32)..[31] = 1;
    final sig1 = schnorrSign(fromHex('243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89'),
        'B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF', aux1);
    expect(hexOf(sig1).toUpperCase(),
        '6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A');
  });

  test('加密結果與電腦端相同', () {
    final k = SharedKeys.derive('group-secret-for-test');
    expect(k.kid, 'd50a22365efd926a');
    final fixed = seal(k, 'abc', Uint8List.fromList(List.filled(12, 7)));
    expect(fixed, 'AQcHBwcHBwcHBwcHB9aOKhooGEJ+je8uxzgRBd3bOW7EtUXSX5T/puqXillkSiN/');
    expect(open(k, fixed), 'abc');
  });

  test('長訊息來回、竄改偵測', () {
    final k = SharedKeys.derive('x');
    final long = '畫面' * 500;
    final box = seal(k, long);
    expect(open(k, box), long);
    expect(open(SharedKeys.derive('y'), box), isNull);
  });
}
