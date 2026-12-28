package app.atomconnect.client

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

/** Receives Firebase data messages for calls: shows the ringing notification / full-screen call screen. */
class PushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) { PushRegistrar.upload(this, token) }

    override fun onMessageReceived(msg: RemoteMessage) {
        val d = msg.data
        when (d["type"]) {
            "call" -> {
                // App on screen: its inbox socket already shows the call, do not ring twice
                if (MainActivity.foreground || !Account.signedIn(this)) return
                val name = d["alias"]?.takeIf { it.isNotEmpty() } ?: d["fromName"] ?: "Unknown"
                CallNotifications.showIncoming(this, d["room"] ?: return, d["fromId"] ?: return, name, d["inContacts"] != "1")
            }
            "call-cancel" -> CallNotifications.dismiss(this, d["room"])
            "msg" -> {
                // App on screen: the web client already got it over the inbox socket. Otherwise alert; the message itself stays
                // on the server until the app is opened and downloads it into its local database.
                if (MainActivity.foreground || !Account.signedIn(this)) return
                val name = d["alias"]?.takeIf { it.isNotEmpty() } ?: d["fromName"] ?: "New message"
                MessageNotifications.show(this, d["fromId"] ?: return, name, d["body"] ?: "")
            }
        }
    }
}

/** Uploads this phone's FCM token to the server for the signed-in account. */
object PushRegistrar {
    fun available(ctx: Context) = try { FirebaseApp.getApps(ctx).isNotEmpty() } catch (_: Exception) { false }

    /** Fetches the current token and registers it (call after sign-in and on app start). */
    fun sync(ctx: Context) {
        if (!available(ctx) || !Account.signedIn(ctx)) return
        try { FirebaseMessaging.getInstance().token.addOnSuccessListener { upload(ctx, it) } } catch (_: Exception) {}
    }

    fun upload(ctx: Context, token: String) {
        if (!Account.signedIn(ctx)) return
        Account.request(ctx, "PUT", "/me/devices/push", JSONObject().put("token", token).put("kind", "fcm"))
    }
}

object CallNotifications {
    private const val CHANNEL = "incoming_call_v1"
    const val ID = 100
    const val EXTRA_ROOM = "room"
    const val EXTRA_FROM = "fromId"
    const val EXTRA_NAME = "name"
    const val EXTRA_UNKNOWN = "unknown"
    @Volatile var activeRoom: String? = null

    fun showIncoming(ctx: Context, room: String, fromId: String, name: String, unknown: Boolean) {
        if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            val ring: Uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Rings when someone calls you"
                setSound(ring, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                enableVibration(true); vibrationPattern = longArrayOf(0, 600, 400, 600, 400)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            })
        }
        activeRoom = room
        val extras = { i: Intent -> i.putExtra(EXTRA_ROOM, room).putExtra(EXTRA_FROM, fromId).putExtra(EXTRA_NAME, name).putExtra(EXTRA_UNKNOWN, unknown) }
        val imm = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        val full = PendingIntent.getActivity(ctx, 1, extras(Intent(ctx, IncomingCallActivity::class.java)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), imm)
        val accept = PendingIntent.getActivity(ctx, 2, acceptIntent(ctx, room, fromId), imm)
        val decline = PendingIntent.getBroadcast(ctx, 3, extras(Intent(ctx, CallActionReceiver::class.java)), imm)
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_call)
            .setColor(Palette.current(ctx).accent)
            .setContentTitle(name)
            .setContentText(if (unknown) "Incoming call, not in your contacts" else "Incoming call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true).setAutoCancel(false)
            .setTimeoutAfter(45_000)
            .setFullScreenIntent(full, true)
            .setContentIntent(full)
            .addAction(0, "Decline", decline)
            .addAction(0, "Accept", accept)
            .build()
        n.flags = n.flags or Notification.FLAG_INSISTENT // keep ringing until answered, declined or timed out
        nm.notify(ID, n)
    }

    /** Intent that opens the app, joins the room and reports "accept". */
    fun acceptIntent(ctx: Context, room: String, fromId: String): Intent =
        Intent(ctx, MainActivity::class.java).setAction("app.atomconnect.client.ACCEPT_CALL")
            .setData(Uri.parse("atomconnect://join/$room"))
            .putExtra("autojoin", true).putExtra(EXTRA_FROM, fromId)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)

    fun dismiss(ctx: Context, room: String?) {
        if (room != null && activeRoom != null && room != activeRoom) return
        activeRoom = null
        ctx.getSystemService(NotificationManager::class.java).cancel(ID)
        IncomingCallActivity.current?.finish()
    }
}

/** Decline pressed in the notification. */
class CallActionReceiver : android.content.BroadcastReceiver() {
    override fun onReceive(ctx: Context, i: Intent) {
        val room = i.getStringExtra(CallNotifications.EXTRA_ROOM) ?: return
        val from = i.getStringExtra(CallNotifications.EXTRA_FROM) ?: return
        Account.answer(ctx, from, room, "decline")
        CallNotifications.dismiss(ctx, room)
    }
}
