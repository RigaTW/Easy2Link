package tw.emuremote.emu_remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * 掛機通知：在背景連著公共 Nostr 中繼站，收到群組電腦送出的通知就跳出手機通知。
 * 通知內容用群組密鑰加密，中繼站看不到；收件標記也是由群組密鑰推導，不用另外登記。
 */
class AlertService : Service() {
    companion object {
        const val CH_SERVICE = "monitor"
        const val CH_ALERT = "alerts"
        const val CH_INFO = "alerts_info"
        const val CH_SNAP = "snapshots"
        const val KIND = 25871
        private const val PREFS = "emu_remote"
        val DEFAULT_RELAYS = listOf(
            "wss://nos.lol", "wss://relay.primal.net", "wss://nostr.mom", "wss://relay.snort.social",
            "wss://offchain.pub", "wss://relay.nostr.net", "wss://relay.damus.io",
        )

        fun enabled(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("alertsOn", null) == "1"

        fun start(ctx: Context) {
            ContextCompat.startForegroundService(ctx, Intent(ctx, AlertService::class.java))
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, AlertService::class.java))
        }

        var running = false
            private set
    }

    private val client = OkHttpClient.Builder().pingInterval(30, TimeUnit.SECONDS).connectTimeout(15, TimeUnit.SECONDS).build()
    private val sockets = mutableMapOf<String, WebSocket>()
    private val backoff = mutableMapOf<String, Long>()
    private val handler = Handler(Looper.getMainLooper())
    private val seen = object : LinkedHashMap<String, Boolean>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > 500
    }
    private var keys: P2pKeys? = null
    private var tag = ""
    private var closed = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        createChannels(this)
        // 點這則常駐通知：打開 App 的「通知」分頁
        val open = tapIntent(JSONObject().put("kind", "service"), 0)
        val n = NotificationCompat.Builder(this, CH_SERVICE)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(Lang.str(this, R.string.service_title))
            .setContentText(Lang.str(this, R.string.service_text))
            .setContentIntent(open)
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, 1, n, type)
        running = true
        if (!loadConfig()) {
            stopSelf()
            return START_NOT_STICKY
        }
        closed = false
        connectAll()
        return START_STICKY
    }

    override fun onDestroy() {
        closed = true
        running = false
        handler.removeCallbacksAndMessages(null)
        for (ws in sockets.values) ws.close(1000, null)
        sockets.clear()
        super.onDestroy()
    }

    private var relays = DEFAULT_RELAYS

    /** 讀取 App 存的綁定資料（群組密鑰、中繼站）。 */
    private fun loadConfig(): Boolean {
        val raw = getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("member", null) ?: return false
        if (raw.isEmpty()) return false
        return try {
            val ep = JSONObject(raw).getJSONObject("endpoint")
            val secret = ep.optString("secret", "")
            if (secret.isEmpty()) return false
            keys = P2pKeys.derive(secret)
            tag = P2pKeys.hex(P2pKeys.hmac(secret.toByteArray(), "emuremote/alert".toByteArray()))
            val r = ep.optJSONArray("relays")
            relays = if (r != null && r.length() > 0) (0 until r.length()).map { r.getString(it) } else DEFAULT_RELAYS
            true
        } catch (e: Exception) {
            false
        }
    }

    private fun connectAll() {
        for (url in relays) if (!sockets.containsKey(url)) connect(url)
    }

    private fun connect(url: String) {
        if (closed) return
        val req = Request.Builder().url(url).build()
        val ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                backoff[url] = 5000
                val filter = JSONObject()
                    .put("kinds", JSONArray().put(KIND))
                    .put("#p", JSONArray().put(tag))
                    .put("since", System.currentTimeMillis() / 1000 - 120)
                webSocket.send(JSONArray().put("REQ").put("alerts").put(filter).toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handler.post { onRelay(text) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = retry(url, webSocket)
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = retry(url, webSocket)
        })
        sockets[url] = ws
    }

    private fun retry(url: String, ws: WebSocket) {
        handler.post {
            if (sockets[url] === ws) sockets.remove(url)
            if (closed) return@post
            val wait = backoff[url] ?: 5000
            backoff[url] = minOf(wait * 2, 120_000)
            handler.postDelayed({ if (!sockets.containsKey(url)) connect(url) }, wait)
        }
    }

    private fun onRelay(text: String) {
        val k = keys ?: return
        try {
            val msg = JSONArray(text)
            if (msg.optString(0) != "EVENT") return
            val ev = msg.getJSONObject(2)
            val id = ev.optString("id")
            if (seen.containsKey(id)) return
            seen[id] = true
            if (ev.optInt("kind") != KIND) return
            val tags = ev.optJSONArray("tags") ?: return
            var s = ""
            var p = ""
            for (i in 0 until tags.length()) {
                val t = tags.getJSONArray(i)
                if (t.length() < 2) continue
                if (t.getString(0) == "s") s = t.getString(1)
                if (t.getString(0) == "p") p = t.getString(1)
            }
            if ((s != "alert" && s != "snap") || p != tag) return
            val plain = P2pKeys.open(k, ev.optString("content")) ?: return
            val env = JSONObject(plain)
            if (env.optString("s") != s) return
            if (Math.abs(System.currentTimeMillis() - env.optLong("t")) > 30 * 60_000) return
            val a = env.getJSONObject("m")
            val aid = a.optString("id")
            if (aid.isNotEmpty()) {
                if (seen.containsKey("a:$aid")) return
                seen["a:$aid"] = true
            }
            if (s == "snap") notifySnapshot(a) else notifyAlert(a)
        } catch (_: Exception) {
        }
    }

    private fun tapIntent(a: JSONObject, nid: Int): PendingIntent {
        val tap = Intent(this, MainActivity::class.java).apply {
            action = "tw.emuremote.ALERT"
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("alertHost", a.optString("host"))
            putExtra("alertDevice", a.optString("device"))
            putExtra("alertName", a.optString("name"))
            putExtra("alertHostName", a.optString("hostName"))
            putExtra("alertText", a.optString("text"))
            putExtra("alertError", a.optString("error"))
            putExtra("alertKind", a.optString("kind"))
            putExtra("alertTime", a.optLong("t", System.currentTimeMillis()))
        }
        return PendingIntent.getActivity(this, nid, tap, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /** 定時截圖：通知欄顯示模擬器畫面，每台只留最新一張，不響鈴。 */
    private fun notifySnapshot(a: JSONObject) {
        val bytes = Base64.decode(a.optString("img"), Base64.DEFAULT)
        val bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) ?: return
        val nid = (a.optString("host") + a.optString("device") + "#snap").hashCode()
        val n = NotificationCompat.Builder(this, CH_SNAP)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(titleOf(a))
            .setContentText(a.optString("hostName"))
            .setLargeIcon(bmp)
            .setStyle(NotificationCompat.BigPictureStyle().bigPicture(bmp).bigLargeIcon(null as android.graphics.Bitmap?))
            .setContentIntent(tapIntent(a, nid))
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
            .setWhen(a.optLong("t", System.currentTimeMillis()))
            .setShowWhen(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setGroup(CH_SNAP)
            .build()
        post(nid, n, CH_SNAP, Lang.str(this, R.string.ch_snap))
    }

    private fun notifyAlert(a: JSONObject) {
        val kind = a.optString("kind")
        val info = kind == "recovered" || kind == "relaunched"
        val nid = (a.optString("host") + a.optString("device")).hashCode()
        val body = listOf(a.optString("hostName"), ServerMsgs.tr(this, a.optString("error"))).filter { it.isNotEmpty() }.joinToString(" · ")
        val ch = if (info) CH_INFO else CH_ALERT
        val n = NotificationCompat.Builder(this, ch)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(titleOf(a))
            .setContentText(body)
            .setContentIntent(tapIntent(a, nid))
            .setAutoCancel(true)
            .setWhen(a.optLong("t", System.currentTimeMillis()))
            .setShowWhen(true)
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(if (info) NotificationCompat.PRIORITY_LOW else NotificationCompat.PRIORITY_HIGH)
            .setGroup(ch)
            .build()
        // 同一台模擬器只留最新一則
        post(nid, n, ch, Lang.str(this, if (info) R.string.ch_info else R.string.ch_alert))
    }

    /** 通知標題「模擬器名稱：狀況」。電腦送來的是中文，介面語言不是中文時翻成英文（App 點進去看到的也會翻）。 */
    private fun titleOf(a: JSONObject): String {
        val name = a.optString("name")
        val text = a.optString("text")
        if (Lang.isZh(this)) return "$name：$text"
        return "${ServerMsgs.tr(this, name)}: ${ServerMsgs.tr(this, text)}"
    }

    /**
     * 通知多的時候系統會自動收成一疊，點那一疊只會單純打開 App、不知道點了什麼（App 開著時看起來就像沒反應）。
     * 所以自己分組並附上「整疊」的通知：點它會打開「通知」分頁。
     */
    private fun post(nid: Int, n: Notification, ch: String, title: String) {
        val nm = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        // 從舊版更新上來，或換了分類（警報→已恢復）：先拿掉同一則，才會換到新的那一疊
        if (nm.activeNotifications.any { it.id == nid && it.notification.group != ch }) nm.cancel(nid)
        nm.notify(nid, n)
        val sum = NotificationCompat.Builder(this, ch)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title)
            .setContentText(Lang.str(this, R.string.summary_text))
            .setContentIntent(tapIntent(JSONObject().put("kind", "service"), 0))
            .setGroup(ch)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setAutoCancel(true)
            .build()
        nm.notify("summary", ch.hashCode(), sum)
    }
}

fun createChannels(ctx: Context) {
    if (Build.VERSION.SDK_INT < 26) return
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    nm.createNotificationChannel(
        NotificationChannel(AlertService.CH_ALERT, Lang.str(ctx, R.string.ch_alert), NotificationManager.IMPORTANCE_HIGH).apply {
            description = Lang.str(ctx, R.string.ch_alert_desc)
        },
    )
    nm.createNotificationChannel(
        NotificationChannel(AlertService.CH_INFO, Lang.str(ctx, R.string.ch_info), NotificationManager.IMPORTANCE_LOW).apply {
            description = Lang.str(ctx, R.string.ch_info_desc)
        },
    )
    nm.createNotificationChannel(
        NotificationChannel(AlertService.CH_SNAP, Lang.str(ctx, R.string.ch_snap), NotificationManager.IMPORTANCE_LOW).apply {
            description = Lang.str(ctx, R.string.ch_snap_desc)
        },
    )
    nm.createNotificationChannel(
        NotificationChannel(AlertService.CH_SERVICE, Lang.str(ctx, R.string.ch_service), NotificationManager.IMPORTANCE_MIN).apply {
            description = Lang.str(ctx, R.string.ch_service_desc)
            setShowBadge(false)
        },
    )
}

/** 開機後自動恢復掛機通知。 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (AlertService.enabled(context)) {
            try {
                AlertService.start(context)
            } catch (_: Exception) {
            }
        }
    }
}

/** 與電腦端 p2pcrypto.js 相同的金鑰推導與 ChaCha20 + HMAC-SHA256 解密。 */
class P2pKeys(val kid: String, val enc: ByteArray, val mac: ByteArray) {
    companion object {
        fun hmac(key: ByteArray, data: ByteArray): ByteArray {
            val m = Mac.getInstance("HmacSHA256")
            m.init(SecretKeySpec(key, "HmacSHA256"))
            return m.doFinal(data)
        }

        fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

        fun derive(secret: String): P2pKeys {
            val k = secret.toByteArray()
            return P2pKeys(
                hex(hmac(k, "emuremote/kid".toByteArray()).copyOfRange(0, 8)),
                hmac(k, "emuremote/enc".toByteArray()),
                hmac(k, "emuremote/mac".toByteArray()),
            )
        }

        fun open(keys: P2pKeys, payload: String): String? {
            val b = try {
                Base64.decode(payload, Base64.DEFAULT)
            } catch (_: Exception) {
                return null
            }
            if (b.size < 45 || b[0].toInt() != 1) return null
            val nonce = b.copyOfRange(1, 13)
            val ct = b.copyOfRange(13, b.size - 32)
            val tag = b.copyOfRange(b.size - 32, b.size)
            if (!MessageDigest.isEqual(tag, hmac(keys.mac, nonce + ct))) return null
            return try {
                String(chacha20(keys.enc, nonce, ct), Charsets.UTF_8)
            } catch (_: Exception) {
                null
            }
        }

        private fun le(b: ByteArray, o: Int) =
            (b[o].toInt() and 0xff) or ((b[o + 1].toInt() and 0xff) shl 8) or ((b[o + 2].toInt() and 0xff) shl 16) or ((b[o + 3].toInt() and 0xff) shl 24)

        private fun qr(w: IntArray, a: Int, b: Int, c: Int, d: Int) {
            w[a] += w[b]; w[d] = Integer.rotateLeft(w[d] xor w[a], 16)
            w[c] += w[d]; w[b] = Integer.rotateLeft(w[b] xor w[c], 12)
            w[a] += w[b]; w[d] = Integer.rotateLeft(w[d] xor w[a], 8)
            w[c] += w[d]; w[b] = Integer.rotateLeft(w[b] xor w[c], 7)
        }

        /** ChaCha20（RFC 8439），計數器從 0 開始。 */
        fun chacha20(key: ByteArray, nonce: ByteArray, data: ByteArray): ByteArray {
            val out = ByteArray(data.size)
            val st = IntArray(16)
            val w = IntArray(16)
            var counter = 0
            var off = 0
            while (off < data.size) {
                st[0] = 0x61707865; st[1] = 0x3320646e; st[2] = 0x79622d32; st[3] = 0x6b206574
                for (i in 0..7) st[4 + i] = le(key, i * 4)
                st[12] = counter
                for (i in 0..2) st[13 + i] = le(nonce, i * 4)
                st.copyInto(w)
                repeat(10) {
                    qr(w, 0, 4, 8, 12); qr(w, 1, 5, 9, 13); qr(w, 2, 6, 10, 14); qr(w, 3, 7, 11, 15)
                    qr(w, 0, 5, 10, 15); qr(w, 1, 6, 11, 12); qr(w, 2, 7, 8, 13); qr(w, 3, 4, 9, 14)
                }
                for (i in 0 until 64) {
                    if (off + i >= data.size) break
                    val word = w[i / 4] + st[i / 4]
                    out[off + i] = (data[off + i].toInt() xor ((word ushr (8 * (i % 4))) and 0xff)).toByte()
                }
                counter++
                off += 64
            }
            return out
        }
    }
}
