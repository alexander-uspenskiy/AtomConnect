package app.atomconnect.client

import android.content.Context
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * The signed-in account as the web client reports it (MainActivity.Bridge.setAccount). Native code needs the
 * session token to answer or decline a call from a notification while the web page is not running.
 * Stored in app-private storage (not readable by other apps).
 */
object Account {
    private fun sp(ctx: Context) = ctx.applicationContext.getSharedPreferences("atomconnect_account", Context.MODE_PRIVATE)

    fun set(ctx: Context, json: String) {
        if (json.isEmpty()) { sp(ctx).edit().clear().apply(); return }
        val o = JSONObject(json)
        sp(ctx).edit().putString("token", o.getString("token")).putString("userId", o.getString("userId"))
            .putString("server", o.getString("server")).apply()
    }
    fun token(ctx: Context): String? = sp(ctx).getString("token", null)
    fun server(ctx: Context): String? = sp(ctx).getString("server", null)
    fun signedIn(ctx: Context) = token(ctx) != null && server(ctx) != null

    /** Calls the signaling Worker on a background thread. onDone(status code or -1). */
    fun request(ctx: Context, method: String, path: String, body: JSONObject, onDone: ((Int) -> Unit)? = null) {
        val token = token(ctx); val server = server(ctx)
        if (token == null || server == null) { onDone?.invoke(-1); return }
        thread {
            var code = -1
            try {
                val scheme = if (server.startsWith("localhost")) "http" else "https"
                val c = URL("$scheme://$server$path").openConnection() as HttpURLConnection
                c.requestMethod = method; c.connectTimeout = 8000; c.readTimeout = 8000; c.doOutput = true
                c.setRequestProperty("authorization", "Bearer $token"); c.setRequestProperty("content-type", "application/json")
                c.outputStream.use { it.write(body.toString().toByteArray()) }
                code = c.responseCode; c.disconnect()
            } catch (_: Exception) {}
            onDone?.invoke(code)
        }
    }

    fun answer(ctx: Context, to: String, room: String, action: String) =
        request(ctx, "POST", "/call/answer", JSONObject().put("to", to).put("room", room).put("action", action))
}
