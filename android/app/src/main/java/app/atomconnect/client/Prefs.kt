package app.atomconnect.client

import android.content.Context
import android.net.Uri

/** Server settings, editable in SettingsActivity. */
class Prefs(ctx: Context) {
    private val sp = ctx.getSharedPreferences("atomconnect", Context.MODE_PRIVATE)

    /** Web client URL, e.g. https://atomconnect-client.example.workers.dev */
    var clientUrl: String
        get() = sp.getString("clientUrl", null) ?: BuildConfig.DEFAULT_URL
        set(v) = sp.edit().putString("clientUrl", v.trim().trimEnd('/')).apply()

    /** Optional signaling host override, passed to the client as ?server=host (empty = client default). */
    var signalingHost: String
        get() = sp.getString("signalingHost", "") ?: ""
        set(v) = sp.edit().putString("signalingHost", v.trim()).apply()

    fun reset() = sp.edit().clear().apply()

    /** Full URL to load; room (optional) becomes the #hash the client joins. */
    fun targetUrl(room: String? = null): String {
        val b = Uri.parse(clientUrl).buildUpon()
        if (signalingHost.isNotEmpty()) b.appendQueryParameter("server", signalingHost)
        if (!room.isNullOrEmpty()) b.fragment(room)
        return b.build().toString()
    }

    companion object {
        /** Returns an error message, or null when the URL is acceptable. */
        fun validateUrl(s: String): String? {
            val u = Uri.parse(s.trim())
            if (u.scheme != "https") return "URL must start with https:// (camera and mic need a secure origin)"
            if (u.host.isNullOrEmpty()) return "URL has no host"
            return null
        }
    }
}
