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
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

class MainActivity : FlutterActivity() {
    /** 從通知點進來時，要打開的模擬器（交給 Flutter 讀取一次）。 */
    private var launchAlert: Map<String, String>? = null
    private var native: MethodChannel? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        // 系統重建畫面、從「最近使用」回來時會再給一次舊的 intent，那不是使用者剛點的通知
        val fromHistory = ((intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
        if (savedInstanceState == null && !fromHistory) takeAlertFrom(intent)
        super.onCreate(savedInstanceState)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takeAlertFrom(intent)
        // App 已經開著：馬上告訴 Flutter，不靠「回到前景」的事件（App 在最前面時不一定會有）
        if (launchAlert != null) native?.invokeMethod("alertTapped", null)
    }

    private fun takeAlertFrom(i: Intent?) {
        val host = i?.getStringExtra("alertHost") ?: return
        launchAlert = mapOf(
            "host" to host,
            "device" to (i.getStringExtra("alertDevice") ?: ""),
            "name" to (i.getStringExtra("alertName") ?: ""),
            "hostName" to (i.getStringExtra("alertHostName") ?: ""),
            "text" to (i.getStringExtra("alertText") ?: ""),
            "error" to (i.getStringExtra("alertError") ?: ""),
            "kind" to (i.getStringExtra("alertKind") ?: ""),
            "t" to i.getLongExtra("alertTime", 0).toString(),
        )
        i.removeExtra("alertHost")
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        native = null
        super.cleanUpFlutterEngine(flutterEngine)
    }

    /** 系統的通知設定：鈴聲、震動、各類通知分開開關。 */
    private fun openNotifSettings() {
        startActivity(
            if (Build.VERSION.SDK_INT >= 26) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
            },
        )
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
                    if (ok) result.success(null) else result.error("write", Lang.str(this, R.string.prefs_write_failed), null)
                }
                "openUrl" -> {
                    val url = call.argument<String>("url") ?: ""
                    try {
                        require(url.startsWith("https://"))
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                        result.success(true)
                    } catch (_: Exception) {
                        result.success(false)
                    }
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
        val ch = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "emu_remote/native")
        native = ch
        ch.setMethodCallHandler { call, result ->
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
                                "notifAllowed" to NotificationManagerCompat.from(this).areNotificationsEnabled(),
                                "batteryFree" to pm.isIgnoringBatteryOptimizations(packageName),
                            ),
                        )
                    }
                    "askNotifPermission" -> {
                        // 還沒問過就跳出詢問；拒絕過兩次系統不會再問，只能到設定頁打開
                        val asked = prefs.getString("notifAsked", null) == "1"
                        val canAsk = Build.VERSION.SDK_INT >= 33 &&
                            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
                            (!asked || ActivityCompat.shouldShowRequestPermissionRationale(this, Manifest.permission.POST_NOTIFICATIONS))
                        if (canAsk) {
                            prefs.edit().putString("notifAsked", "1").commit()
                            ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7)
                        } else {
                            openNotifSettings()
                        }
                        result.success(null)
                    }
                    "openNotifSettings" -> {
                        openNotifSettings()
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
