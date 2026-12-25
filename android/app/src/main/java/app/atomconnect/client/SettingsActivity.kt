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

        fun label(t: String) = TextView(this).apply { text = t; setPadding(0, pad / 2, 0, 4) }
        fun field(v: String, hint: String) = EditText(this).apply {
            setText(v); this.hint = hint; setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
        }

        val url = field(prefs.clientUrl, BuildConfig.DEFAULT_URL)
        val sig = field(prefs.signalingHost, "optional, e.g. signaling.example.workers.dev")
        val msg = TextView(this).apply { setTextColor(0xFFB00020.toInt()) }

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
        }
        val reset = Button(this).apply {
            text = "Reset to default"
            setOnClickListener { prefs.reset(); url.setText(prefs.clientUrl); sig.setText(""); msg.text = "" }
        }

        setContentView(ScrollView(this).apply {
            addView(LinearLayout(this@SettingsActivity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(pad, pad * 2, pad, pad)
                addView(TextView(context).apply { text = "AtomConnect server"; textSize = 22f })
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
