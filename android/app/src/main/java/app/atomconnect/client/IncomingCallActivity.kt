package app.atomconnect.client

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity

/** Full-screen "incoming call" over the lock screen (launched by the notification's full-screen intent). */
class IncomingCallActivity : AppCompatActivity() {
    companion object { @Volatile var current: IncomingCallActivity? = null }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        val room = intent.getStringExtra(CallNotifications.EXTRA_ROOM) ?: return finish()
        val from = intent.getStringExtra(CallNotifications.EXTRA_FROM) ?: return finish()
        val name = intent.getStringExtra(CallNotifications.EXTRA_NAME) ?: "Unknown"
        val unknown = intent.getBooleanExtra(CallNotifications.EXTRA_UNKNOWN, false)
        val pad = (24 * resources.displayMetrics.density).toInt()

        fun text(t: String, size: Float, color: Int) = TextView(this).apply { text = t; textSize = size; setTextColor(color); gravity = Gravity.CENTER; setPadding(0, pad / 3, 0, pad / 3) }
        val accept = Button(this).apply {
            text = "Accept"
            setOnClickListener {
                CallNotifications.dismiss(this@IncomingCallActivity, room)
                Account.answer(applicationContext, from, room, "accept")
                // dismiss the keyguard so the call screen is usable, then open the app in the room
                getSystemService(KeyguardManager::class.java).requestDismissKeyguard(this@IncomingCallActivity, null)
                startActivity(CallNotifications.acceptIntent(this@IncomingCallActivity, room, from))
                finish()
            }
        }
        val decline = Button(this).apply {
            text = "Decline"
            setOnClickListener { Account.answer(applicationContext, from, room, "decline"); CallNotifications.dismiss(this@IncomingCallActivity, room); finish() }
        }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(pad, pad, pad, pad)
            setBackgroundColor(0xFF0d9488.toInt())
            addView(text("Incoming call", 15f, 0xCCFFFFFF.toInt()))
            addView(text(name, 30f, 0xFFFFFFFF.toInt()))
            if (unknown) addView(text("not in your contacts", 14f, 0xCCFFFFFF.toInt()))
            addView(LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, pad * 2, 0, 0)
                addView(decline, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = pad / 2 })
                addView(accept, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginStart = pad / 2 })
            })
        })
    }

    override fun onDestroy() { if (current === this) current = null; super.onDestroy() }
}
