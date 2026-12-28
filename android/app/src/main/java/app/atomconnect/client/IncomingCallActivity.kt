package app.atomconnect.client

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.View
import android.widget.ImageView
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

        val d = resources.displayMetrics.density
        val p = Palette.current(this)
        fun text(t: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
            text = t; textSize = size; setTextColor(color); gravity = Gravity.CENTER; setPadding(0, pad / 4, 0, pad / 4)
            if (bold) typeface = Typeface.DEFAULT_BOLD
        }
        fun oval(color: Int) = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(color) }
        // round action button with a label underneath
        fun action(label: String, color: Int, rotate: Float, onClick: () -> Unit) = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER
            val size = (72 * d).toInt()
            addView(ImageView(context).apply {
                setImageResource(R.drawable.ic_call); setColorFilter(0xFFFFFFFF.toInt()); rotation = rotate
                background = oval(color); setPadding((20 * d).toInt(), (20 * d).toInt(), (20 * d).toInt(), (20 * d).toInt())
                isClickable = true; isFocusable = true; contentDescription = label; setOnClickListener { onClick() }
            }, LinearLayout.LayoutParams(size, size))
            addView(text(label, 14f, 0xE6FFFFFF.toInt()))
        }
        val accept = action("Accept", 0xFF22c55e.toInt(), 0f) {
            CallNotifications.dismiss(this@IncomingCallActivity, room)
            Account.answer(applicationContext, from, room, "accept")
            // dismiss the keyguard so the call screen is usable, then open the app in the room
            getSystemService(KeyguardManager::class.java).requestDismissKeyguard(this@IncomingCallActivity, null)
            startActivity(CallNotifications.acceptIntent(this@IncomingCallActivity, room, from))
            finish()
        }
        val decline = action("Decline", 0xFFef4444.toInt(), 135f) {
            Account.answer(applicationContext, from, room, "decline"); CallNotifications.dismiss(this@IncomingCallActivity, room); finish()
        }
        val avatar = TextView(this).apply {
            text = name.trim().take(1).uppercase(); textSize = 44f; setTextColor(p.callTintFg); gravity = Gravity.CENTER; typeface = Typeface.DEFAULT_BOLD
            background = oval(p.callTint)
        }
        val av = (112 * d).toInt()
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER_HORIZONTAL; setPadding(pad, pad * 3, pad, pad * 2)
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(p.callTop, p.callBottom))
            addView(text("Incoming call", 15f, 0xCCFFFFFF.toInt()))
            addView(View(context), LinearLayout.LayoutParams(1, pad))
            addView(avatar, LinearLayout.LayoutParams(av, av))
            addView(text(name, 30f, 0xFFFFFFFF.toInt(), true).apply { setPadding(0, pad / 2, 0, 0) })
            if (unknown) addView(text("Not in your contacts", 14f, 0xB3FFFFFF.toInt()))
            addView(View(context), LinearLayout.LayoutParams(1, 0, 1f))
            addView(LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER
                addView(decline, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
                addView(accept, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = pad })
        })
    }

    override fun onDestroy() { if (current === this) current = null; super.onDestroy() }
}
