package app.atomconnect.client

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.*
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : AppCompatActivity() {
    private lateinit var web: WebView
    private lateinit var root: FrameLayout
    private lateinit var errorPanel: View
    private lateinit var errorText: TextView
    private lateinit var prefs: Prefs
    private var pendingWebPermission: PermissionRequest? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pageLoaded = false
    private var pendingJoin: String? = null
    private var pendingChat: String? = null
    private var pendingGoogle: String? = null

    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val req = pendingWebPermission ?: return@registerForActivityResult
        pendingWebPermission = null
        val granted = mutableListOf<String>()
        for (r in req.resources) when (r) {
            PermissionRequest.RESOURCE_VIDEO_CAPTURE -> if (has(Manifest.permission.CAMERA)) granted += r
            PermissionRequest.RESOURCE_AUDIO_CAPTURE -> if (has(Manifest.permission.RECORD_AUDIO)) granted += r
        }
        if (granted.isEmpty()) req.deny() else req.grant(granted.toTypedArray())
    }

    private val fileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val cb = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        cb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data))
    }

    // Photo library (system photo picker, no permission needed) and camera, for <input type=file accept="image/*" [capture]>
    private val pickLauncher = registerForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(20)) { uris ->
        val cb = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }
    private var cameraUri: Uri? = null
    private val cameraLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val cb = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        cb.onReceiveValue(if (res.resultCode == RESULT_OK) cameraUri?.let { arrayOf(it) } else null)
    }
    private val cameraPermLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) startCamera() else { fileCallback?.onReceiveValue(null); fileCallback = null; toast("Allow the camera in Settings to take photos") }
    }

    private fun startCamera() {
        // the manifest declares CAMERA, so the capture intent only works once the permission is granted
        if (!has(Manifest.permission.CAMERA)) { cameraPermLauncher.launch(Manifest.permission.CAMERA); return }
        val dir = java.io.File(cacheDir, "camera").apply { deleteRecursively(); mkdirs() }
        val uri = androidx.core.content.FileProvider.getUriForFile(this, "$packageName.files", java.io.File(dir, "photo-${System.currentTimeMillis()}.jpg"))
        cameraUri = uri
        try {
            cameraLauncher.launch(Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
        } catch (_: ActivityNotFoundException) { fileCallback?.onReceiveValue(null); fileCallback = null; toast("No camera app found") }
    }

    private val notifLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { /* the service runs either way; this only decides whether its notification is visible */ }

    private fun has(p: String) = checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this)
        errorText = TextView(this).apply { textSize = 16f; setPadding(48, 48, 48, 24) }
        errorPanel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            addView(errorText)
            addView(Button(context).apply { text = "Retry"; setOnClickListener { load() } })
            addView(Button(context).apply { text = "Server settings"; setOnClickListener { startActivity(Intent(context, SettingsActivity::class.java)) } })
        }
        root = FrameLayout(this).apply {
            addView(web, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            addView(errorPanel, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        }
        setContentView(root)
        applyPalette()
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(b.left, b.top, b.right, b.bottom); insets
        }

        web.settings.apply {
            javaScriptEnabled = true; domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false; allowContentAccess = false
            userAgentString = "$userAgentString AtomConnectAndroid/${BuildConfig.VERSION_NAME}"
        }
        web.addJavascriptInterface(Bridge(), "AtomAndroid")
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                // Stay inside the app for the configured host; send everything else (mailto, GitHub) to the system
                if (r.url.host == Uri.parse(prefs.clientUrl).host) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, r.url)) }
                return true
            }
            override fun onReceivedError(v: WebView, r: WebResourceRequest, e: WebResourceError) {
                if (r.isForMainFrame) showError("Cannot reach ${prefs.clientUrl}\n${e.description}")
            }
            override fun onReceivedHttpError(v: WebView, r: WebResourceRequest, e: WebResourceResponse) {
                if (r.isForMainFrame) showError("Server answered HTTP ${e.statusCode} for ${prefs.clientUrl}")
            }
            override fun onPageFinished(v: WebView, url: String) {
                v.evaluateJavascript(DOWNLOAD_HOOK, null)
                pageLoaded = true
                pendingJoin?.let { pendingJoin = null; v.evaluateJavascript("window.atomJoin&&atomJoin('$it')", null) }
                pendingGoogle?.let { pendingGoogle = null; v.postDelayed({ v.evaluateJavascript("window.atomGoogle&&atomGoogle('$it')", null) }, 500) }
                pendingChat?.let { pendingChat = null; v.postDelayed({ v.evaluateJavascript("window.atomOpenChat&&atomOpenChat('$it')", null) }, 500) }
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(req: PermissionRequest) {
                runOnUiThread {
                    if (req.origin.host != Uri.parse(prefs.clientUrl).host) return@runOnUiThread req.deny()
                    val need = mutableListOf<String>()
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in req.resources && !has(Manifest.permission.CAMERA)) need += Manifest.permission.CAMERA
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in req.resources && !has(Manifest.permission.RECORD_AUDIO)) need += Manifest.permission.RECORD_AUDIO
                    if (need.isEmpty()) return@runOnUiThread req.grant(req.resources.filter {
                        it == PermissionRequest.RESOURCE_VIDEO_CAPTURE || it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }.toTypedArray())
                    pendingWebPermission = req
                    permLauncher.launch(need.toTypedArray())
                }
            }
            override fun onShowFileChooser(w: WebView, cb: ValueCallback<Array<Uri>>, p: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null); fileCallback = cb
                val types = p.acceptTypes.filter { it.isNotBlank() }
                val media = types.isNotEmpty() && types.all { it.startsWith("image/") || it.startsWith("video/") }
                val imagesOnly = media && types.all { it.startsWith("image/") }
                return runCatching {
                    when {
                        p.isCaptureEnabled && imagesOnly -> startCamera()
                        media -> pickLauncher.launch(androidx.activity.result.PickVisualMediaRequest(
                            if (imagesOnly) ActivityResultContracts.PickVisualMedia.ImageOnly else ActivityResultContracts.PickVisualMedia.ImageAndVideo))
                        else -> fileLauncher.launch(p.createIntent())
                    }
                    true
                }.getOrElse { fileCallback = null; false }
            }
        }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            // Back never navigates the single-page client away mid-call; it sends the app to the background
            override fun handleOnBackPressed() { moveTaskToBack(true) }
        })
        load(intent)
    }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); load(intent) }

    private fun load(i: Intent? = null) {
        errorPanel.visibility = View.GONE
        // atomconnect://google?code=<64 hex> -> hand the Sign in with Google code to the page; never reload it
        val google = i?.data?.takeIf { it.scheme == "atomconnect" && it.host == "google" }?.getQueryParameter("code")?.takeIf { Regex("[0-9a-f]{64}").matches(it) }
        if (google != null) {
            if (pageLoaded) web.evaluateJavascript("window.atomGoogle&&atomGoogle('$google')", null) else pendingGoogle = google
            if (pageLoaded || web.url != null) return
        }
        // atomconnect://join/<room> -> that room on the configured server
        // atomconnect://chat/<userId> -> open that conversation (from a message notification)
        val chat = i?.data?.takeIf { it.scheme == "atomconnect" && it.host == "chat" }?.lastPathSegment?.takeIf { Regex("[0-9A-Za-z]{10}").matches(it) }
        if (chat != null && pageLoaded) { web.evaluateJavascript("window.atomOpenChat&&atomOpenChat('$chat')", null); return }
        pendingChat = chat
        val room = i?.data?.takeIf { it.scheme == "atomconnect" && it.host == "join" }?.lastPathSegment?.takeIf { Regex("[\\w-]{1,64}").matches(it) }
        val autoJoin = room != null && i?.getBooleanExtra("autojoin", false) == true // accepted call: join straight away
        if (autoJoin) showOverLock(true) // accepted from the lock screen: keep the call visible and the screen on until it ends
        if (autoJoin && pageLoaded) { web.evaluateJavascript("window.atomJoin&&atomJoin('$room')", null); return }
        pendingJoin = if (autoJoin) room else null
        pageLoaded = false
        web.loadUrl(prefs.targetUrl(room))
    }

    /** Colors everything native to the scheme chosen on the page: system bars, the area behind the page, the error screen. */
    private fun applyPalette() {
        val p = Palette.current(this)
        web.setBackgroundColor(p.bg)
        paintBars(p.surface, p.dark)
        errorPanel.setBackgroundColor(p.callTop) // a solid scheme color with white text, readable in light and dark
        errorText.setTextColor(0xFFFFFFFF.toInt())
        val panel = errorPanel as ViewGroup
        for (i in 0 until panel.childCount) (panel.getChildAt(i) as? Button)?.let {
            it.backgroundTintList = android.content.res.ColorStateList.valueOf(0xFFFFFFFF.toInt()); it.setTextColor(p.callTop)
        }
    }

    private fun paintBars(color: Int, dark: Boolean) {
        window.statusBarColor = color; window.navigationBarColor = color
        root.setBackgroundColor(color) // Android 15+ draws edge to edge: this is what shows behind the bars there
        val ctl = androidx.core.view.WindowInsetsControllerCompat(window, window.decorView)
        ctl.isAppearanceLightStatusBars = !dark; ctl.isAppearanceLightNavigationBars = !dark
    }

    private fun showError(t: String) { errorText.text = t; errorPanel.visibility = View.VISIBLE }

    private fun setCallActive(active: Boolean) {
        val svc = Intent(this, CallService::class.java)
        if (active) {
            if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            runCatching { androidx.core.content.ContextCompat.startForegroundService(this, svc) }
        } else { stopService(svc); showOverLock(false) }
    }

    /** Lets the activity show above the keyguard (only while an accepted call is up). */
    private fun showOverLock(on: Boolean) {
        if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(on); setTurnScreenOn(on) }
        else {
            val f = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            if (on) window.addFlags(f) else window.clearFlags(f)
        }
    }

    override fun onResume() { super.onResume(); foreground = true; PushRegistrar.sync(this) }
    override fun onPause() { foreground = false; super.onPause() }

    override fun onDestroy() { stopService(Intent(this, CallService::class.java)); super.onDestroy() }

    /** Saves a file received over the data channel (blob: downloads do not work in WebView by themselves). */
    inner class Bridge {
        /** Called by the web client when a call starts or ends; keeps the process alive in the background while active. */
        /** The web client reports the signed-in account (or "" on sign-out): needed to answer calls natively and to register for push. */
        @JavascriptInterface
        fun setAccount(json: String) {
            runCatching { Account.set(applicationContext, json) }
            if (json.isNotEmpty()) runOnUiThread {
                if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                PushRegistrar.sync(applicationContext)
            }
        }

        /** Chat message alert from the web client (it only calls this while the page is hidden or unfocused). */
        @JavascriptInterface
        fun notify(title: String, body: String, peer: String) { MessageNotifications.show(applicationContext, peer, title.take(60), body.take(200)) }

        /** Unread total from the web client; 0 clears the message notifications. */
        @JavascriptInterface
        fun setBadge(count: Int) { if (count <= 0) MessageNotifications.clearAll(applicationContext) }

        /** Colours the system bars to match the page (called on theme change and when a call starts or ends). */
        @JavascriptInterface
        fun setBars(color: String, dark: Boolean) {
            runOnUiThread { runCatching { paintBars(android.graphics.Color.parseColor(color), dark) } }
        }

        /** The page's Update button (shown when releases.json lists a newer APK); progress goes back to window.atomUpdate. */
        @JavascriptInterface
        fun update() {
            runOnUiThread {
                Updater.start(this@MainActivity, prefs.clientUrl) { state, percent ->
                    runOnUiThread { web.evaluateJavascript("window.atomUpdate&&atomUpdate('$state',$percent)", null) }
                }
            }
        }

        /** The color scheme chosen on the page (see Palette); sent on load and on every change. */
        @JavascriptInterface
        fun setTheme(json: String) {
            if (Palette.save(applicationContext, json)) runOnUiThread { applyPalette() }
        }

        @JavascriptInterface
        fun callState(active: Boolean) { runOnUiThread { setCallActive(active) } }

        /** Old entry point (the blob: download hook): saves to Downloads. */
        @JavascriptInterface
        fun save(name: String, mime: String, b64: String) = file("save", name, mime, b64)

        /**
         * Hands a received attachment to the system. action: "photo" = save an image to the gallery (Pictures/AtomConnect),
         * "save" = Downloads, "open" = view in another app, "share" = share sheet. Runs on the WebView's bridge thread.
         */
        @JavascriptInterface
        fun file(action: String, name: String, mime: String, b64: String) {
            runCatching {
                val safe = name.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").take(120).ifEmpty { "file" }
                val type = mimeFor(safe, mime)
                val bytes = Base64.decode(b64, Base64.DEFAULT)
                when {
                    action == "photo" && type.startsWith("image/") && Build.VERSION.SDK_INT >= 29 -> savePhoto(safe, type, bytes)
                    action == "open" -> viewFile(safe, type, bytes)
                    action == "share" || action == "photo" -> shareFile(safe, type, bytes) // before Android 10 there is no permission-free gallery write
                    else -> saveDownload(safe, type, bytes)
                }
            }.onFailure { toast("Failed: ${it.message}", true) }
        }
    }

    private fun toast(msg: String, long: Boolean = false) =
        runOnUiThread { Toast.makeText(this, msg, if (long) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show() }

    private fun mimeFor(name: String, mime: String): String {
        if (mime.isNotEmpty() && mime != "application/octet-stream") return mime
        val ext = name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    private fun saveDownload(name: String, mime: String, bytes: ByteArray) {
        val v = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
        }
        val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v)!!
        contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
        toast("Saved $name to Downloads")
    }

    private fun savePhoto(name: String, mime: String, bytes: ByteArray) {
        val v = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, name)
            put(MediaStore.Images.Media.MIME_TYPE, mime)
            put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/AtomConnect")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val uri = contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v)!!
        try {
            contentResolver.openOutputStream(uri)!!.use { it.write(bytes) }
            contentResolver.update(uri, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) { contentResolver.delete(uri, null, null); throw e }
        toast("Saved to gallery (Pictures/AtomConnect)")
    }

    /** Writes the bytes to the app cache and returns a content:// uri other apps may read (see res/xml/file_paths.xml). */
    private fun cacheUri(name: String, bytes: ByteArray): Uri {
        val dir = java.io.File(cacheDir, "shared").apply { deleteRecursively(); mkdirs() }
        val f = java.io.File(dir, name).apply { writeBytes(bytes) }
        return androidx.core.content.FileProvider.getUriForFile(this, "$packageName.files", f)
    }

    private fun viewFile(name: String, mime: String, bytes: ByteArray) {
        val uri = cacheUri(name, bytes)
        val i = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        runOnUiThread {
            try { startActivity(Intent.createChooser(i, name)) }
            catch (_: ActivityNotFoundException) { toast("No app can open this file. Use Save instead", true) }
        }
    }

    private fun shareFile(name: String, mime: String, bytes: ByteArray) {
        val uri = cacheUri(name, bytes)
        val i = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        runOnUiThread { startActivity(Intent.createChooser(i, name)) }
    }

    companion object {
        /** True while the app is on screen: the push service skips ringing then, the web inbox socket handles it. */
        @Volatile var foreground = false
        private const val DOWNLOAD_HOOK = """
(function(){ if (window.__atomDl) return; window.__atomDl = 1;
document.addEventListener('click', function(e){
  var a = e.target.closest && e.target.closest('a[download]');
  if (!a || a.href.indexOf('blob:') !== 0) return;
  e.preventDefault(); e.stopPropagation();
  fetch(a.href).then(function(r){ return r.blob(); }).then(function(b){
    var fr = new FileReader();
    fr.onload = function(){ AtomAndroid.save(a.download || 'file', b.type || '', String(fr.result).split(',')[1] || ''); };
    fr.readAsDataURL(b);
  });
}, true); })();"""
    }
}
