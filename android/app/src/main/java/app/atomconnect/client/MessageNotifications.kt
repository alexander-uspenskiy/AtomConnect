package app.atomconnect.client

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat

/** Chat message alerts, one notification per contact; tapping opens that chat (atomconnect://chat/<userId>). */
object MessageNotifications {
    private const val CHANNEL = "messages_v1"
    private const val GROUP = "messages"

    fun show(ctx: Context, peer: String, title: String, body: String) {
        if (!Regex("[0-9A-Za-z]{10}").matches(peer)) return
        if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null)
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Messages", NotificationManager.IMPORTANCE_HIGH).apply { description = "New chat messages" })
        val open = Intent(ctx, MainActivity::class.java).setAction("app.atomconnect.client.OPEN_CHAT")
            .setData(Uri.parse("atomconnect://chat/$peer"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pi = PendingIntent.getActivity(ctx, peer.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_call)
            .setColor(Palette.current(ctx).accent)
            .setContentTitle(title).setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setGroup(GROUP).setAutoCancel(true).setContentIntent(pi)
            .build()
        nm.notify(peer.hashCode(), n)
    }

    /** Called when everything is read: remove the message notifications. */
    fun clearAll(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 23) nm.activeNotifications.filter { it.id != CallNotifications.ID && it.notification.group == GROUP }.forEach { nm.cancel(it.id) }
    }
}
