package tw.emuremote.emu_remote

import android.content.Context
import org.json.JSONObject
import android.content.res.Configuration
import java.util.Locale

/** 介面語言：App 設定裡選的（Prefs 的 lang），沒選就跟隨手機系統。和 lib/l10n.dart 的 isZh 一致。 */
object Lang {
    fun isZh(ctx: Context): Boolean =
        when (ctx.getSharedPreferences("emu_remote", Context.MODE_PRIVATE).getString("lang", null)) {
            "zh" -> true
            "en" -> false
            else -> Locale.getDefault().language == "zh"
        }

    /** strings.xml 裡的文字，用選的語言（中文都在 values-zh，其他在 values）。 */
    fun str(ctx: Context, id: Int): String {
        val conf = Configuration(ctx.resources.configuration)
        conf.setLocale(if (isZh(ctx)) Locale("zh") else Locale.ENGLISH)
        return ctx.createConfigurationContext(conf).getString(id)
    }
}

/**
 * 電腦送來的中文訊息（通知內容、錯誤）在介面語言不是中文時翻成英文。
 * 對照表和 App（lib/l10n.dart）、電腦端共用：flutter_assets/assets/msgs.en.json。
 * {1} {2}… 代表任意文字，會再翻一次；同一個編號出現第二次要是同樣的文字。
 */
object ServerMsgs {
    /** re：比對用；groups：{n} → 第幾個擷取群組；en：英文樣板 */
    private class Entry(val re: Regex, val groups: Map<String, Int>, val en: String)

    private var catalog: List<Entry>? = null
    private val ph = Regex("""\{(\d+)\}""")

    fun tr(ctx: Context, s: String): String {
        if (Lang.isZh(ctx) || s.isEmpty()) return s
        val cat = load(ctx) ?: return s
        return tr(cat, s, 0)
    }

    @Synchronized
    private fun load(ctx: Context): List<Entry>? {
        catalog?.let { return it }
        return try {
            val text = ctx.assets.open("flutter_assets/assets/msgs.en.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
            val arr = JSONObject(text).getJSONArray("msgs")
            val list = (0 until arr.length()).mapNotNull { i ->
                val e = arr.optJSONArray(i) ?: return@mapNotNull null
                if (e.length() < 2) null else compile(e.getString(0), e.getString(1))
            }
            catalog = list
            list
        } catch (_: Exception) {
            null
        }
    }

    /** 每個 {n} 第一次出現是一個擷取群組；再出現就用反向參照（數字編號，舊版 Android 也支援）。 */
    private fun compile(pat: String, en: String): Entry {
        val b = StringBuilder("^")
        val groups = HashMap<String, Int>()
        var i = 0
        for (m in ph.findAll(pat)) {
            if (m.range.first > i) b.append(Regex.escape(pat.substring(i, m.range.first)))
            val n = m.groupValues[1]
            val g = groups[n]
            if (g == null) {
                groups[n] = groups.size + 1
                b.append("([\\s\\S]*?)")
            } else {
                b.append("(?:\\").append(g).append(")")
            }
            i = m.range.last + 1
        }
        if (i < pat.length) b.append(Regex.escape(pat.substring(i)))
        b.append("$")
        return Entry(Regex(b.toString()), groups, en)
    }

    private fun tr(cat: List<Entry>, s: String, depth: Int): String {
        if (s.isEmpty() || depth > 4) return s
        if (s.contains('\n')) return s.split('\n').joinToString("\n") { tr(cat, it, depth) }
        // 對照表的每一句都有中文或全形符號，沒有的就不用比對
        if (s.none { it.code >= 0x2E80 }) return s
        for (e in cat) {
            val m = e.re.matchEntire(s) ?: continue
            return ph.replace(e.en) { x ->
                val g = e.groups[x.groupValues[1]]
                if (g == null) x.value else tr(cat, m.groupValues[g], depth + 1)
            }
        }
        return s
    }
}
