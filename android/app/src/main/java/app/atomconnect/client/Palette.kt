package app.atomconnect.client

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import org.json.JSONObject

/**
 * The color scheme chosen on the web page (client/public/theme.js), so the native screens and notifications match it.
 * The page sends both the light and the dark set; "system" mode is resolved here. Teal until the page has reported.
 */
class Palette(
    val dark: Boolean, val bg: Int, val surface: Int, val line: Int, val fg: Int, val mute: Int,
    val accent: Int, val accentFg: Int, val danger: Int,
    val callTop: Int, val callBottom: Int, val callTint: Int, val callTintFg: Int,
) {
    companion object {
        private const val KEY = "palette"
        private fun store(ctx: Context) = ctx.getSharedPreferences("theme", Context.MODE_PRIVATE)

        /** Stores the page's report; returns false (keeping the old one) when it is not a complete set of colors. */
        fun save(ctx: Context, json: String): Boolean {
            if (json.length > 4000 || runCatching { parse(JSONObject(json), false) }.isFailure || runCatching { parse(JSONObject(json), true) }.isFailure) return false
            store(ctx).edit().putString(KEY, json).apply()
            return true
        }

        fun current(ctx: Context): Palette {
            val systemDark = ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
            val saved = store(ctx).getString(KEY, null)
            if (saved != null) runCatching {
                val o = JSONObject(saved)
                return parse(o, when (o.optString("mode")) { "dark" -> true; "light" -> false; else -> systemDark })
            }
            return teal(systemDark)
        }

        private fun parse(o: JSONObject, dark: Boolean): Palette {
            val s = o.getJSONObject(if (dark) "dark" else "light")
            val call = o.getJSONObject("call")
            fun JSONObject.color(name: String): Int {
                val v = getString(name)
                require(Regex("#[0-9a-fA-F]{6}").matches(v))
                return Color.parseColor(v)
            }
            return Palette(
                dark, s.color("bg"), s.color("surface"), s.color("line"), s.color("fg"), s.color("mute"),
                s.color("accent"), s.color("accentFg"), s.color("danger"),
                call.color("top"), call.color("bottom"), call.color("tint"), call.color("tintFg"),
            )
        }

        private fun teal(dark: Boolean): Palette {
            fun c(light: String, night: String) = Color.parseColor(if (dark) night else light)
            return Palette(
                dark, c("#f6f7f9", "#0b0d11"), c("#ffffff", "#13161c"), c("#dee2e8", "#2a303b"), c("#111827", "#e6e9ee"), c("#646e7d", "#949dab"),
                c("#0d9488", "#2dd4bf"), c("#ffffff", "#042f2e"), c("#b91c1c", "#f87171"),
                Color.parseColor("#0f766e"), Color.parseColor("#042f2e"), Color.parseColor("#ccfbf1"), Color.parseColor("#0f766e"),
            )
        }
    }
}
