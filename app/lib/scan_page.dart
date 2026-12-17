import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import 'l10n.dart';
import 'store.dart';

/// 掃描電腦控制台上的 QR Code，回傳解析後的連結。
class ScanPage extends StatefulWidget {
  const ScanPage({super.key});

  @override
  State<ScanPage> createState() => _ScanPageState();
}

class _ScanPageState extends State<ScanPage> {
  final _controller = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  bool _done = false;
  String? _hint;

  void _onDetect(BarcodeCapture capture) {
    if (_done) return;
    for (final b in capture.barcodes) {
      final raw = b.rawValue;
      if (raw == null) continue;
      final link = EmuLink.parse(raw);
      if (link != null) {
        _done = true;
        Navigator.of(context).pop(link);
        return;
      }
      setState(() => _hint = tr('這不是 Easy2Link 的 QR Code', "This isn't an Easy2Link QR code"));
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(title: Text(tr('掃描 QR Code', 'Scan QR code')), backgroundColor: Colors.black, foregroundColor: Colors.white),
      body: Stack(
        children: [
          MobileScanner(
            controller: _controller,
            onDetect: _onDetect,
            errorBuilder: (context, error) => Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Text(
                    tr('無法使用相機：${error.errorCode.name}\n請到系統設定允許 Easy2Link 使用相機。',
                        "Can't use the camera: ${error.errorCode.name}\nAllow Easy2Link to use the camera in system settings."),
                    style: const TextStyle(color: Colors.white), textAlign: TextAlign.center),
              ),
            ),
          ),
          Center(
            child: Container(
              width: 240,
              height: 240,
              decoration: BoxDecoration(border: Border.all(color: Colors.white70, width: 2), borderRadius: BorderRadius.circular(12)),
            ),
          ),
          Positioned(
            left: 0,
            right: 0,
            bottom: 48,
            child: Text(
              _hint ?? tr('對準電腦控制台上「綁定手機」或朋友給你的分享 QR Code', 'Point at the pairing QR code in the console on your computer, or a share QR code from a friend'),
              textAlign: TextAlign.center,
              style: const TextStyle(color: Colors.white, fontSize: 15),
            ),
          ),
        ],
      ),
    );
  }
}
