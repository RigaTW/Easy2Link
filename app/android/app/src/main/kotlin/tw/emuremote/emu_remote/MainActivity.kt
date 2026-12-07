package tw.emuremote.emu_remote

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

class MainActivity : FlutterActivity() {
    /** 從通知點進來時，要打開的模擬器（交給 Flutter 讀取一次）。 */
    private var launchAlert: Map<String, String>? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        takeAlertFrom(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takeAlertFrom(intent)
    }

    private fun takeAlertFrom(i: Intent?) {
        val host = i?.getStringExtra("alertHost") ?: return
        launchAlert = mapOf(
            "host" to host,
            "device" to (i.getStringExtra("alertDevice") ?: ""),
            "name" to (i.getStringExtra("alertName") ?: ""),
        )
        i.removeExtra("alertHost")
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val prefs = getSharedPreferences("emu_remote", Context.MODE_PRIVATE)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "emu_remote/prefs").setMethodCallHandler { call, result ->
            when (call.method) {
                "get" -> result.success(prefs.getString(call.argument<String>("key"), null))
                "set" -> {
                    // commit：確定寫進手機儲存空間才回應（apply 是背景寫入，App 馬上被關掉可能沒存到）
                    val ok = prefs.edit().putString(call.argument<String>("key"), call.argument<String>("value")).commit()
                    if (ok) result.success(null) else result.error("write", "設定寫入失敗", null)
                }
                "keepScreenOn" -> {
                    // 觀看畫面時螢幕不要自己關掉
                    if (call.argument<Boolean>("on") == true) window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    else window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "emu_remote/native").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "appVersion" -> {
                        val pi = packageManager.getPackageInfo(packageName, 0)
                        val code = if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode else @Suppress("DEPRECATION") pi.versionCode.toLong()
                        result.success(mapOf("versionCode" to code, "versionName" to (pi.versionName ?: "")))
                    }
                    // ---------- 掛機通知 ----------
                    "alertsStart" -> {
                        prefs.edit().putString("alertsOn", "1").commit()
                        AlertService.start(this)
                        result.success(true)
                    }
                    "alertsStop" -> {
                        prefs.edit().putString("alertsOn", "0").commit()
                        AlertService.stop(this)
                        result.success(true)
                    }
                    "alertsRestart" -> {
                        // 換了綁定（群組密鑰）要重新訂閱
                        if (AlertService.enabled(this)) {
                            AlertService.stop(this)
                            AlertService.start(this)
                        }
                        result.success(true)
                    }
                    "alertsState" -> {
                        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                        result.success(
                            mapOf(
                                "on" to AlertService.enabled(this),
                                "running" to AlertService.running,
                                "notifAllowed" to (Build.VERSION.SDK_INT < 33 ||
                                    ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED),
                                "batteryFree" to pm.isIgnoringBatteryOptimizations(packageName),
                            ),
                        )
                    }
                    "askNotifPermission" -> {
                        if (Build.VERSION.SDK_INT >= 33) {
                            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7)
                        }
                        result.success(null)
                    }
                    "askBatteryFree" -> {
                        // 讓系統不要在省電時切斷背景連線
                        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
                        result.success(null)
                    }
                    "takeLaunchAlert" -> {
                        result.success(launchAlert)
                        launchAlert = null
                    }
                    // ---------- App 更新 ----------
                    "cacheDir" -> result.success(cacheDir.absolutePath)
                    "installApk" -> {
                        if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
                            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                            result.success("permission")
                        } else {
                            val file = File(call.argument<String>("path")!!)
                            val uri = FileProvider.getUriForFile(this, "$packageName.files", file)
                            startActivity(
                                Intent(Intent.ACTION_VIEW).apply {
                                    setDataAndType(uri, "application/vnd.android.package-archive")
                                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                                },
                            )
                            result.success("ok")
                        }
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("native", e.message, null)
            }
        }
        // App 更新後重新打開：如果有開掛機通知，確定背景服務有在跑
        if (AlertService.enabled(this) && !AlertService.running) {
            try {
                AlertService.start(this)
            } catch (_: Exception) {
            }
        }
    }
}
