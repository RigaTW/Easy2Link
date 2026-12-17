import Flutter
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    guard let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "EmuRemotePrefs") else { return }
    let channel = FlutterMethodChannel(name: "emu_remote/prefs", binaryMessenger: registrar.messenger())
    channel.setMethodCallHandler { call, result in
      let args = call.arguments as? [String: Any]
      let key = args?["key"] as? String ?? ""
      switch call.method {
      case "get":
        result(UserDefaults.standard.string(forKey: "emu_remote." + key))
      case "set":
        UserDefaults.standard.set(args?["value"] as? String, forKey: "emu_remote." + key)
        result(nil)
      case "appVersion":
        let info = Bundle.main.infoDictionary
        result([
          "versionName": info?["CFBundleShortVersionString"] as? String ?? "",
          "versionCode": Int(info?["CFBundleVersion"] as? String ?? "") ?? 0,
        ])
      case "openUrl":
        guard let s = args?["url"] as? String, s.hasPrefix("https://"), let url = URL(string: s) else {
          result(false)
          return
        }
        UIApplication.shared.open(url) { ok in result(ok) }
      case "keepScreenOn":
        // 觀看畫面時螢幕不要自己關掉
        UIApplication.shared.isIdleTimerDisabled = (args?["on"] as? Bool) ?? false
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }
}
