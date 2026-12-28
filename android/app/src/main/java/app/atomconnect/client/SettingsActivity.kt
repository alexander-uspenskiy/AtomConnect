package app.atomconnect.client

import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.ViewGroup
import android.widget.*
import androidx.appcompat.app.AppCompatActivity

class SettingsActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = Prefs(this)
        val pad = (20 * resources.displayMetrics.density).toInt()
        val p = Palette.current(this)
        fun tint(c: Int) = android.content.res.ColorStateList.valueOf(c)
        fun Button.styled() = apply { backgroundTintList = tint(p.accent); setTextColor(p.accentFg) }

        fun label(t: String) = TextView(this).apply { text = t; setTextColor(p.mute); setPadding(0, pad / 2, 0, 4) }
        fun field(v: String, hint: String) = EditText(this).apply {
            setText(v); this.hint = hint; setSingleLine()
            setTextColor(p.fg); setHintTextColor(p.mute); backgroundTintList = tint(p.accent)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }

        val url = field(prefs.clientUrl, BuildConfig.DEFAULT_URL)
        val sig = field(prefs.signalingHost, "optional, e.g. signaling.example.workers.dev")
        val msg = TextView(this).apply { setTextColor(p.danger) }

        val save = Button(this).apply {
            text = "Save and open"
            setOnClickListener {
                val err = Prefs.validateUrl(url.text.toString())
                if (err != null) { msg.text = err; return@setOnClickListener }
                prefs.clientUrl = url.text.toString()
                prefs.signalingHost = sig.text.toString().removePrefix("https://").trimEnd('/')
                startActivity(Intent(this@SettingsActivity, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP))
                finish()
            }
        }.styled()
        val reset = Button(this).apply {
            text = "Reset to default"
            setOnClickListener { prefs.reset(); url.setText(prefs.clientUrl); sig.setText(""); msg.text = "" }
        }.styled()

        window.statusBarColor = p.bg; window.navigationBarColor = p.bg
        androidx.core.view.WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = !p.dark; isAppearanceLightNavigationBars = !p.dark
        }
        setContentView(ScrollView(this).apply {
            setBackgroundColor(p.bg)
            addView(LinearLayout(this@SettingsActivity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(pad, pad * 2, pad, pad)
                addView(TextView(context).apply { text = "AtomConnect server"; textSize = 22f; setTextColor(p.fg) })
                addView(label("Web client URL (https)"))
                addView(url, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                addView(label("Signaling server host (leave empty for the client's default)"))
                addView(sig, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                addView(msg)
                addView(save); addView(reset)
            })
        })
    }
}
