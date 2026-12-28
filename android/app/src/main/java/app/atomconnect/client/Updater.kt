package app.atomconnect.client

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * Self-update for the sideloaded APK: reads releases.json from the configured client, downloads the APK from the same
 * host, checks its SHA-256 and hands it to the system installer, which only accepts it when it is signed with our key.
 * The first update asks the user to confirm; later ones can install without asking (Android 12+).
 */
object Updater {
    @Volatile private var running = false

    /** Started by the page's Update button. [report] gets: downloading (percent), installing, permission, current, error. */
    fun start(activity: Activity, clientUrl: String, report: (String, Int) -> Unit) {
        if (running) return
        if (!activity.packageManager.canRequestPackageInstalls()) {
            report("permission", 0)
            runCatching { activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))) }
            return
        }
        running = true
        val ctx = activity.applicationContext
        Thread {
            try { install(ctx, clientUrl.trimEnd('/') + "/", report) }
            catch (e: Exception) { android.util.Log.w("AtomUpdate", "update failed", e); report("error", 0) }
            finally { running = false }
        }.start()
    }

    private fun open(url: URL): HttpURLConnection {
        require(url.protocol == "https")
        return (url.openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000; readTimeout = 30_000; useCaches = false
            instanceFollowRedirects = false
            if (responseCode != 200) throw java.io.IOException("HTTP $responseCode for $url")
        }
    }

    private fun install(ctx: Context, base: String, report: (String, Int) -> Unit) {
        val manifest = open(URL(base + "releases.json")).inputStream.bufferedReader().use { it.readText() }
        val latest = JSONObject(manifest).getJSONObject("android")
        if (latest.getInt("code") <= BuildConfig.VERSION_CODE) return report("current", 0)
        val apk = URL(URL(base), latest.getString("apk"))
        require(apk.host == URL(base).host)

        report("downloading", 0)
        val connection = open(apk)
        val total = connection.contentLength.toLong()
        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(ctx.packageName)
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        val id = installer.createSession(params)
        var committed = false
        try {
            installer.openSession(id).use { session ->
                val hash = MessageDigest.getInstance("SHA-256")
                session.openWrite("update.apk", 0, total).use { out ->
                    connection.inputStream.use { input ->
                        val buffer = ByteArray(64 * 1024)
                        var done = 0L
                        var shown = 0
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            out.write(buffer, 0, n); hash.update(buffer, 0, n); done += n
                            val percent = if (total > 0) (done * 100 / total).toInt() else 0
                            if (percent >= shown + 5) { shown = percent; report("downloading", percent) }
                        }
                    }
                    session.fsync(out)
                }
                val sha = hash.digest().joinToString("") { "%02x".format(it) }
                if (!sha.equals(latest.getString("sha256"), ignoreCase = true)) throw SecurityException("APK checksum does not match")
                report("installing", 100)
                // mutable: the system adds the status and, when it wants a confirmation, the screen to show
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val status = PendingIntent.getBroadcast(ctx, id, Intent(ctx, InstallReceiver::class.java), flags)
                session.commit(status.intentSender)
                committed = true
            }
        } finally {
            if (!committed) runCatching { installer.abandonSession(id) }
        }
    }
}

/** Result of the install: shows the system's confirmation screen when it asks for one. */
class InstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return
                runCatching { context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            }
            PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE_ABORTED -> {}
            else -> Toast.makeText(context, "Update failed: " + intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE), Toast.LENGTH_LONG).show()
        }
    }
}
