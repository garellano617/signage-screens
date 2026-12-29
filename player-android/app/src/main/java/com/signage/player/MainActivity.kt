package com.signage.player

import android.app.AlertDialog
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.KeyEvent
import android.view.PixelCopy
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import kotlin.system.exitProcess

class MainActivity : ComponentActivity() {
    private lateinit var prefs: Prefs
    private lateinit var cache: MediaCache
    private lateinit var api: Api
    private lateinit var engine: PlaybackEngine

    private lateinit var root: FrameLayout
    private lateinit var content: FrameLayout
    private lateinit var stage: FrameLayout
    private lateinit var overlay: Overlay
    private var videoRegion = "full"
    private lateinit var pairing: View
    /** What picture quality this TV can show (4K / 2K / Full HD). */
    private var caps: DeviceCaps? = null
    private lateinit var pairCode: TextView
    private lateinit var pairHint: TextView
    private lateinit var setup: View
    private lateinit var statusText: TextView
    private lateinit var identifyText: TextView

    private var config: Config? = null
    private var appliedOrientation = -1
    private var networkJob: Job? = null
    private var scheduleJob: Job? = null
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var lastNetError = ""
    private val backPresses = ArrayDeque<Long>()
    private var backHeldMenu = false
    private var backToast: Toast? = null
    // Kiosk without device owner: if another app takes the screen (a Netflix/YouTube/Home button), come back.
    private val ui = Handler(Looper.getMainLooper())
    private var isOnScreen = false
    private var leftOnPurposeUntil = 0L
    private var comeBackTries = 0
    private val comeBack = object : Runnable {
        override fun run() {
            if (isOnScreen || isFinishing || isDestroyed || !RemoteLock.wantFront || SystemClock.elapsedRealtime() < Updater.askingUntil) return
            val pm = getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
            if (pm.isInteractive) runCatching {
                // With the remote lock on, Android allows this even from the background (no "auto-start" needed).
                (RemoteLock.service ?: this@MainActivity).startActivity(Intent(this@MainActivity, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
            }
            // Keep trying while the sign is behind another app (every 2 s for the first half minute, then every 10 s).
            ui.postDelayed(this, if (++comeBackTries < 15) 2_000 else 10_000)
        }
    }
    // Something covering the player (the voice assistant from the remote's microphone button, a pop-up):
    // close it and take the screen back, so the sign never stays stuck under it.
    private var dialogOpen = false
    private var regainStep = 0
    private val regainFocus = object : Runnable {
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            if (hasWindowFocus() || !isOnScreen || dialogOpen || isFinishing || (::setup.isInitialized && setup.visibility == View.VISIBLE) ||
                now < leftOnPurposeUntil || now < Updater.askingUntil) return
            if (regainStep++ == 0) {
                // Remote lock on: "Back" to whatever is on top (closes the assistant), then look again.
                RemoteLock.service?.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_BACK)
                ui.postDelayed(this, 1_500); return
            }
            runCatching {
                (RemoteLock.service ?: this@MainActivity).startActivity(Intent(this@MainActivity, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
            }
            if (regainStep < 5) ui.postDelayed(this, 2_500)
        }
    }
    /** Staff opened Android settings from the player menu: don't pull the player back for a while. */
    private fun leavingOnPurpose() { leftOnPurposeUntil = SystemClock.elapsedRealtime() + 3 * 60_000; RemoteLock.wantFront = false }
    /** Proof of play waiting to be sent with the next check-in. */
    private val plays = ArrayDeque<JSONObject>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        SignageApp.cancelRestart(this) // we're open again: the backup restart timer isn't needed
        WallLink.onShift = { ui.post { if (::overlay.isInitialized) overlay.syncClock() } }
        runCatching { if (Prefs(this).updateStartedAt != 0L) Prefs(this).updateStartedAt = 0L }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        // It kept crashing: show what went wrong instead of closing again (the portal got a report too).
        Prefs(this).crashLoop?.let { showCrashScreen(it); return }
        setContentView(R.layout.activity_main)
        hideSystemBars()
        useBestDisplayMode()

        prefs = Prefs(this)
        cache = MediaCache(this)
        root = findViewById(R.id.root)
        content = findViewById(R.id.content)
        stage = findViewById(R.id.stage)
        overlay = Overlay(this, findViewById(R.id.overlay), cache)
        // Keep the video layer in its area when the size changes (first layout, rotation).
        content.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) content.post { applyRegion() }
        }
        pairing = findViewById(R.id.pairing)
        pairCode = findViewById(R.id.pairCode)
        pairHint = findViewById(R.id.pairHint)
        setup = findViewById(R.id.setup); RemoteLock.setupOpen = setup.visibility == View.VISIBLE
        statusText = findViewById(R.id.statusText)
        identifyText = findViewById(R.id.identifyText)

        root.setOnLongClickListener { showMenu(); true }
        prefs.lastCrash?.let { lastNetError = it; prefs.lastCrash = null }

        if (prefs.serverUrl.isBlank()) showSetup() else start()
    }

    // ---------- startup ----------

    /** Picks 4K / 2K / Full HD for this TV and asks for the best HDMI output mode up to that. */
    @Suppress("DEPRECATION")
    private fun useBestDisplayMode() {
        val c = runCatching { DeviceCaps.detect(this) }.getOrNull() ?: return
        caps = c
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            DeviceCaps.bestMode(windowManager.defaultDisplay, c.tier)?.let { m ->
                Log.i(TAG, "Switching TV output to ${m.physicalWidth}x${m.physicalHeight} @ ${m.refreshRate}")
                window.attributes = window.attributes.also { it.preferredDisplayModeId = m.modeId }
            }
        }
    }

    private fun start() {
        setup.visibility = View.GONE; RemoteLock.setupOpen = false
        api = Api(prefs.serverUrl) { prefs.token }
        if (!::engine.isInitialized) {
            engine = PlaybackEngine(this, stage, cache, lifecycleScope, { api.resolve(it) }, { lastNetError.isEmpty() && isNetworkUp() }) { item -> widgetData(item) }
            engine.caps = caps
            engine.onPlayed = { item, at, sec, playlist ->
                plays.addLast(JSONObject().put("mediaId", item.mediaId).put("name", item.name).put("kind", item.kind)
                    .put("playlist", playlist).put("at", at).put("sec", sec))
                while (plays.size > 5000) plays.removeFirst()
            }
            prefs.pendingPlays?.let { saved -> runCatching { val a = JSONArray(saved); for (i in 0 until a.length()) plays.addLast(a.getJSONObject(i)) } }
            prefs.pendingPlays = null
        }
        // Offline first: play the last config we had right away.
        prefs.configJson?.let { json -> runCatching { Config.parse(json) }.getOrNull()?.takeIf { it.paired }?.let { applyConfig(it) } }
        if (config == null) engine.play(null)

        networkJob?.cancel()
        networkJob = lifecycleScope.launch { networkLoop() }
        scheduleJob?.cancel()
        scheduleJob = lifecycleScope.launch {
            var lastWidgetFetch = 0L
            while (isActive) {
                refreshSchedule()
                // The overlay's clock follows the box's time zone; weather / news on the design refresh every 15 minutes.
                overlay.syncClock()
                if (SystemClock.elapsedRealtime() - lastWidgetFetch > 15 * 60_000L || overlayWidgetsChanged) {
                    lastWidgetFetch = SystemClock.elapsedRealtime(); overlayWidgetsChanged = false
                    config?.let { c -> for (item in overlay.dataWidgets(c)) overlay.setWidgetData(item.mediaId, widgetData(item)) }
                }
                delay(15_000)
            }
        }
    }

    private fun showSetup() {
        setup.visibility = View.VISIBLE; RemoteLock.setupOpen = true
        pairing.visibility = View.GONE
        val input = findViewById<EditText>(R.id.serverInput)
        val error = findViewById<TextView>(R.id.setupError)
        val save = findViewById<Button>(R.id.serverSave)
        input.setText(prefs.serverUrl.ifBlank { "http://" })
        input.setSelection(input.text.length)
        input.requestFocus()
        val submit = {
            var url = input.text.toString().trim().trimEnd('/')
            if (!url.startsWith("http://") && !url.startsWith("https://")) url = "http://$url"
            error.text = getString(R.string.checking)
            save.isEnabled = false
            lifecycleScope.launch {
                val ok = Api(url) { null }.healthCheck()
                save.isEnabled = true
                if (ok) {
                    if (url != prefs.serverUrl) {
                        prefs.token = null
                        prefs.configJson = null
                        config = null
                    }
                    prefs.serverUrl = url
                    error.text = ""
                    start()
                } else {
                    error.text = getString(R.string.cant_reach, url)
                }
            }
        }
        save.setOnClickListener { submit() }
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE || actionId == EditorInfo.IME_ACTION_GO) { submit(); true } else false
        }
    }

    // ---------- talking to the portal ----------

    private suspend fun networkLoop() {
        while (lifecycleScope.isActive) {
            var waitMs = 30_000L
            try {
                if (prefs.token == null) register()
                val batch = plays.take(500)
                val sentAt = SystemClock.elapsedRealtime()
                val hb = api.heartbeat(statusJson().put("plays", JSONArray(batch)))
                ServerClock.sample(sentAt, SystemClock.elapsedRealtime(), hb.optLong("serverTime"))
                overlay.syncClock()
                repeat(batch.size) { if (plays.isNotEmpty()) plays.removeFirst() }
                lastNetError = ""
                if (!hb.optBoolean("paired")) {
                    if (config != null) {
                        // The screen was removed in the portal.
                        config = null
                        prefs.configJson = null
                        engine.stop()
                        overlay.hide()
                    }
                    showPairing(hb.str("pairingCode"))
                    waitMs = 5_000
                } else {
                    pairing.visibility = View.GONE
                    if (config == null || config?.version != hb.str("configVersion")) fetchConfig()
                    handleCommands(hb.optJSONArray("commands"))
                }
                if (!BuildConfig.AMAZON) hb.optJSONObject("app")?.let { app -> lifecycleScope.launch { Updater.check(this@MainActivity, api, app) } }
            } catch (e: CancellationException) {
                throw e
            } catch (e: UnauthorizedException) {
                prefs.token = null
                waitMs = 1_000
            } catch (e: Exception) {
                Log.w(TAG, "Portal unreachable", e)
                lastNetError = e.message ?: e.javaClass.simpleName
                if (config == null && pairing.visibility != View.VISIBLE) {
                    showStatus(getString(R.string.cant_reach, prefs.serverUrl))
                }
                waitMs = 15_000
            }
            withTimeoutOrNull(waitMs) { wake.receive() }
        }
    }

    private suspend fun register() {
        val r = api.register(prefs.deviceId, "${Build.MANUFACTURER} ${Build.MODEL}".trim(), BuildConfig.VERSION_NAME)
        prefs.token = r.getString("token")
        if (!r.optBoolean("paired")) showPairing(r.str("pairingCode"))
    }

    /** Weather/news for a widget. The last good copy is kept on the device for when the internet is down. */
    private suspend fun widgetData(item: Item): String? {
        if (item.widgetJson?.contains("\"type\":\"weather\"") != true && item.widgetJson?.contains("\"type\":\"rss\"") != true) return null
        val file = java.io.File(filesDir, "widget-data-${item.mediaId}.json")
        return try {
            api.widgetData(item.mediaId).also { data -> withContext(Dispatchers.IO) { file.writeText(data) } }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            withContext(Dispatchers.IO) { if (file.exists()) file.readText() else null }
        }
    }

    @Suppress("DEPRECATION")
    private fun isNetworkUp(): Boolean = try {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
        cm.activeNetworkInfo?.isConnected == true
    } catch (e: Exception) {
        true
    }

    private fun showPairing(code: String) {
        hideStatus()
        pairing.visibility = View.VISIBLE
        pairCode.text = code.chunked(3).joinToString(" ")
        pairHint.text = getString(R.string.pair_hint, prefs.serverUrl)
        // QR: scanning it opens the portal's Add screen with this code filled in. Only redrawn when the code changes.
        val qr = findViewById<android.widget.ImageView>(R.id.pairQr)
        if (qr.tag != code) {
            val bmp = runCatching { PairQr.bitmap(PairQr.url(prefs.serverUrl, code)) }.getOrNull()
            findViewById<View>(R.id.pairQrBox).visibility = if (bmp != null) View.VISIBLE else View.GONE
            if (bmp != null) { qr.setImageBitmap(bmp); qr.tag = code }
        }
    }

    private suspend fun fetchConfig() {
        val json = api.config()
        val c = Config.parse(json)
        if (!c.paired) return
        val missing = c.allItems.filter { !cache.isReady(it) }.distinctBy { cache.key(it) }
        missing.forEachIndexed { i, item ->
            if (engine.nowPlaying.isEmpty()) showStatus(getString(R.string.downloading, i + 1, missing.size, item.name))
            try {
                cache.download(api, item, c.allItems)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Download failed: ${item.name}", e)
                engine.lastError = e.message ?: "Download failed: ${item.name}"
            }
        }
        hideStatus()
        prefs.configJson = json
        applyConfig(c)
        cache.prune(c.allItems)
    }

    /** Set when a new design arrives, so its widgets' live data is fetched right away. */
    private var overlayWidgetsChanged = true

    private fun applyConfig(c: Config) {
        if (config?.layersJson != c.layersJson) {
            overlayWidgetsChanged = true
            lifecycleScope.launch { for (item in overlay.dataWidgets(c)) overlay.setWidgetData(item.mediaId, widgetData(item)) }
        }
        config = c
        val s = c.screen
        engine.volume = (s?.volume ?: 100) / 100f
        if (engine.wall != c.wall) {
            engine.wall = c.wall
            // Video wall: also keep in step with the other screens over the local network.
            if (c.wall != null) WallLink.start(this, c.wall, prefs.deviceId, prefs.serverUrl) else WallLink.stop()
            engine.restart()
        }
        if (!BuildConfig.AMAZON) DeviceOwner.applyTimeZone(this, s?.timeZone.orEmpty(), prefs)
        applyOrientation(s?.orientation ?: 0)
        overlay.nativeVideo = caps?.nativeVideo == true && (s?.orientation ?: 0) == 0
        videoRegion = c.videoRegion
        applyRegion()
        overlay.show(c)
        refreshSchedule()
    }

    /** Sizes the video layer to its area (e.g. left 70%) inside the content, which may be rotated. */
    private fun applyRegion() {
        stage.visibility = if (videoRegion == "off") View.GONE else View.VISIBLE
        val r = Config.REGIONS[videoRegion] ?: Config.REGIONS.getValue("full")
        val w = content.width
        val h = content.height
        if (w == 0 || h == 0) return
        val lp = stage.layoutParams as FrameLayout.LayoutParams
        lp.gravity = android.view.Gravity.TOP or android.view.Gravity.START
        lp.leftMargin = Math.round(w * r[0] / 100f)
        lp.topMargin = Math.round(h * r[1] / 100f)
        lp.width = Math.round(w * r[2] / 100f)
        lp.height = Math.round(h * r[3] / 100f)
        stage.layoutParams = lp
    }

    private fun refreshSchedule() {
        val c = config ?: return
        if (c.videoRegion == "off") { engine.stop(); return }
        val (day, minute) = Schedule.now()
        engine.play(Schedule.pick(c, day, minute))
    }

    /** Rotates the content in software, so a TV mounted in portrait works without system settings. */
    private fun applyOrientation(deg: Int) {
        // Full-resolution surfaces can't be rotated: rotated screens play in the window.
        if (engine.rotated != (deg != 0)) { engine.rotated = deg != 0; engine.restart() }
        if (deg == appliedOrientation && root.width > 0) return
        appliedOrientation = deg
        root.post {
            val lp = content.layoutParams as FrameLayout.LayoutParams
            if (deg == 90 || deg == 270) {
                lp.width = root.height
                lp.height = root.width
            } else {
                lp.width = FrameLayout.LayoutParams.MATCH_PARENT
                lp.height = FrameLayout.LayoutParams.MATCH_PARENT
            }
            content.layoutParams = lp
            content.rotation = deg.toFloat()
        }
    }

    /** The TV's address on its local network (for the "Make device owner" tool), e.g. 192.168.1.50. */
    private fun lanIp(): String = runCatching {
        java.net.NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.toList() }
            .filterIsInstance<java.net.Inet4Address>()
            .firstOrNull { it.isSiteLocalAddress }?.hostAddress
    }.getOrNull().orEmpty()

    private fun statusJson(): JSONObject {
        val dm = resources.displayMetrics
        return JSONObject()
            .put("playing", if (::engine.isInitialized) engine.nowPlaying else "")
            .put("playlist", if (::engine.isInitialized) engine.current?.name.orEmpty() else "")
            .put("cacheBytes", cache.bytes())
            .put("freeBytes", cache.freeBytes())
            .put("uptimeSec", SystemClock.elapsedRealtime() / 1000)
            .put("resolution", "${dm.widthPixels}x${dm.heightPixels}")
            .put("quality", caps?.describe().orEmpty())
            .put("deviceOwner", DeviceOwner.describe(this, prefs.ownerKiosk))
            .put("remoteLock", if (BuildConfig.AMAZON) "" else if (RemoteLock.service != null) "on" else "off")
            .put("kiosk", if (kioskEnabled()) "on" else "off")
            .put("timeZoneSet", DeviceOwner.timeZoneResult)
            .put("comeBack", if (BuildConfig.AMAZON) "" else if (RemoteLock.service != null) "remote lock" else
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || Settings.canDrawOverlays(this)) "auto-start" else "off")
            .put("lanIp", lanIp())
            .put("wallSync", WallLink.status)
            .put("timeZone", java.util.TimeZone.getDefault().let { tz -> tz.id + " (UTC" + (if (tz.getOffset(System.currentTimeMillis()) >= 0) "+" else "-") +
                java.lang.String.format(java.util.Locale.US, "%02d:%02d", Math.abs(tz.getOffset(System.currentTimeMillis())) / 3_600_000, Math.abs(tz.getOffset(System.currentTimeMillis())) / 60_000 % 60) + ")" })
            .put("deviceTime", java.text.SimpleDateFormat("EEE HH:mm", java.util.Locale.US).format(java.util.Date()))
            .put("androidVersion", Build.VERSION.RELEASE)
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("configVersion", config?.version.orEmpty())
            .put("update", Updater.status)
            .put("error", lastNetError.ifEmpty { if (::engine.isInitialized) engine.lastError else "" })
    }

    // ---------- remote commands ----------

    private suspend fun handleCommands(cmds: JSONArray?) {
        if (cmds == null) return
        for (i in 0 until cmds.length()) {
            when (cmds.optJSONObject(i)?.str("type")) {
                "reload" -> { fetchConfig(); engine.restart() }
                "clear_cache" -> {
                    engine.stop()
                    overlay.hide()
                    cache.clear()
                    config = null
                    fetchConfig()
                }
                "screenshot" -> { delay(300); captureScreenshot() }
                "identify" -> identify()
                "restart_app" -> restartApp()
                // Device owner only: restart the whole TV; otherwise restart the app.
                "reboot" -> { delay(1500); if (!DeviceOwner.reboot(this)) restartApp() }
                // Remove device owner (to uninstall the app or use the TV normally).
                "release_owner" -> DeviceOwner.release(this)
            }
        }
    }

    private fun identify() {
        identifyText.text = config?.screen?.name ?: getString(R.string.app_name)
        identifyText.visibility = View.VISIBLE
        lifecycleScope.launch {
            delay(10_000)
            identifyText.visibility = View.GONE
        }
    }

    private fun captureScreenshot() {
        val v = window.decorView
        if (v.width == 0 || v.height == 0) return
        val bmp = Bitmap.createBitmap(v.width, v.height, Bitmap.Config.ARGB_8888)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // PixelCopy includes video in a TextureView and web content. A full-resolution (4K) surface
            // isn't part of the window: copy it separately and put it underneath.
            val surface = if (::engine.isInitialized) engine.visibleSurface() else null
            PixelCopy.request(window, bmp, { result ->
                if (result != PixelCopy.SUCCESS) { Log.w(TAG, "PixelCopy failed: $result"); return@request }
                if (surface == null || surface.width == 0 || !surface.holder.surface.isValid) { uploadScreenshot(bmp); return@request }
                val under = Bitmap.createBitmap(surface.width, surface.height, Bitmap.Config.ARGB_8888)
                PixelCopy.request(surface, under, { r2 ->
                    uploadScreenshot(if (r2 == PixelCopy.SUCCESS) composite(bmp, under, surface) else bmp)
                }, Handler(Looper.getMainLooper()))
            }, Handler(Looper.getMainLooper()))
        } else {
            v.draw(Canvas(bmp))
            uploadScreenshot(bmp)
        }
    }

    /** Window copy + the surface copy at the surface's spot. Where the window is see-through (the hole over the surface) the surface shows. */
    private fun composite(win: Bitmap, under: Bitmap, surface: View): Bitmap {
        val out = Bitmap.createBitmap(win.width, win.height, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        c.drawColor(android.graphics.Color.BLACK)
        val loc = IntArray(2).also { surface.getLocationInWindow(it) }
        val dst = android.graphics.Rect(loc[0], loc[1], loc[0] + surface.width, loc[1] + surface.height)
        // Some TVs fill the hole with black instead of leaving it see-through: then draw the surface on top.
        val cx = (dst.centerX()).coerceIn(0, win.width - 1)
        val cy = (dst.centerY()).coerceIn(0, win.height - 1)
        val holeIsClear = android.graphics.Color.alpha(win.getPixel(cx, cy)) < 255
        if (holeIsClear) { c.drawBitmap(under, null, dst, null); c.drawBitmap(win, 0f, 0f, null) }
        else { c.drawBitmap(win, 0f, 0f, null); c.drawBitmap(under, null, dst, null) }
        return out
    }

    private fun uploadScreenshot(full: Bitmap) {
        lifecycleScope.launch {
            try {
                val jpeg = withContext(Dispatchers.Default) {
                    // Full HD and good JPEG quality, so big text in the portal's screenshot isn't blocky.
                    val scale = minOf(1f, 1920f / full.width)
                    val small = if (scale < 1f) Bitmap.createScaledBitmap(full, (full.width * scale).toInt(), (full.height * scale).toInt(), true) else full
                    ByteArrayOutputStream().also { small.compress(Bitmap.CompressFormat.JPEG, 88, it) }.toByteArray()
                }
                api.screenshot(jpeg)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.w(TAG, "Screenshot upload failed", e)
            }
        }
    }

    private fun restartApp() {
        Restarter.restart(this)
    }

    // ---------- status overlay ----------

    private fun showStatus(text: String) {
        statusText.text = text
        statusText.visibility = View.VISIBLE
    }

    private fun hideStatus() {
        statusText.visibility = View.GONE
    }

    // ---------- remote: everything blocked while playing; BACK 3 times exits, BACK held 3 s opens the menu ----------

    /** Keys still allowed while playing: the TV's own volume and power. */
    private fun allowedKey(code: Int) = code == KeyEvent.KEYCODE_VOLUME_UP || code == KeyEvent.KEYCODE_VOLUME_DOWN ||
        code == KeyEvent.KEYCODE_VOLUME_MUTE || code == KeyEvent.KEYCODE_POWER || code == KeyEvent.KEYCODE_SLEEP ||
        code == KeyEvent.KEYCODE_WAKEUP

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // The setup screen (server address, pairing) needs the remote.
        if (!::setup.isInitialized || setup.visibility == View.VISIBLE) return super.dispatchKeyEvent(event)
        val code = event.keyCode
        if (code == KeyEvent.KEYCODE_BACK) {
            // Amazon edition: Back leaves the app (Amazon's rule); the menu is on the remote's menu key.
            if (BuildConfig.AMAZON) { if (event.action == KeyEvent.ACTION_UP) finish(); return true }
            if (event.action == KeyEvent.ACTION_DOWN) {
                if (event.repeatCount == 0) backHeldMenu = false
                // Held down for 3 seconds: the menu (server, kiosk, exit).
                if (!backHeldMenu && event.repeatCount > 0 && event.eventTime - event.downTime >= 3_000) {
                    backHeldMenu = true; backPresses.clear(); backToast?.cancel(); showMenu()
                }
                return true
            }
            if (event.action == KeyEvent.ACTION_UP) {
                if (backHeldMenu) { backHeldMenu = false; return true }
                val now = SystemClock.elapsedRealtime()
                backPresses.addLast(now)
                while (backPresses.isNotEmpty() && now - backPresses.first() > 3_000) backPresses.removeFirst()
                backToast?.cancel()
                // Back ×3 opens the menu (update app, portal address, exit…) on every TV.
                if (backPresses.size >= 3) {
                    backPresses.clear()
                    if (!dialogOpen) showMenu()
                    return true
                }
                val left = 3 - backPresses.size
                backToast = Toast.makeText(this, getString(R.string.back_to_menu, left), Toast.LENGTH_SHORT).also { it.show() }
            }
            return true
        }
        if (BuildConfig.AMAZON && event.action == KeyEvent.ACTION_UP && (code == KeyEvent.KEYCODE_MENU || code == KeyEvent.KEYCODE_SETTINGS)) {
            showMenu(); return true
        }
        if (allowedKey(code)) return super.dispatchKeyEvent(event)
        // Every other button (arrows, OK, menu, numbers, play/pause, channel...) does nothing, so the
        // content can't be stopped or left by mistake. (Home and some brand buttons are handled by the TV
        // itself; the menu's kiosk mode keeps the player on screen for those.)
        return true
    }

    private val homeAlias get() = ComponentName(this, "$packageName.HomeAlias")

    private fun kioskEnabled() = if (BuildConfig.AMAZON) false else if (DeviceOwner.isOwner(this)) prefs.ownerKiosk else
        packageManager.getComponentEnabledSetting(homeAlias) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED

    private fun showMenu() {
        val options = mutableListOf<Pair<String, () -> Unit>>()
        // An update downloaded and waiting: first in the list.
        if (Updater.updateWaiting) options += getString(R.string.menu_update) to {
            if (!Updater.installWaiting(this)) Toast.makeText(this, R.string.update_failed_menu, Toast.LENGTH_LONG).show()
        }
        options += getString(R.string.menu_server) to { showSetup() }
        if (!BuildConfig.AMAZON) options += getString(if (kioskEnabled()) R.string.menu_kiosk_off else R.string.menu_kiosk_on) to { toggleKiosk() }
        if (!BuildConfig.AMAZON && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) {
            options += getString(R.string.menu_autostart) to {
                leavingOnPurpose()
                runCatching {
                    startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
                }
                Unit
            }
        }
        if (!BuildConfig.AMAZON && !RemoteLock.isOn(this)) {
            options += getString(R.string.menu_remote_lock) to {
                leavingOnPurpose()
                runCatching { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
                Toast.makeText(this, R.string.remote_lock_how, Toast.LENGTH_LONG).show()
                Unit
            }
        }
        options += getString(R.string.menu_exit) to { finishAffinity(); exitProcess(0) }
        AlertDialog.Builder(this)
            .setTitle(getString(R.string.menu_title, BuildConfig.VERSION_NAME, prefs.deviceId.takeLast(8)))
            .setItems(options.map { it.first }.toTypedArray()) { _, which -> options[which].second() }
            .setNegativeButton(android.R.string.cancel, null)
            .setOnDismissListener { dialogOpen = false }
            .show()
        dialogOpen = true
    }

    private fun toggleKiosk() {
        val enable = !kioskEnabled()
        // Device owner: no questions; the player becomes (or stops being) the locked home screen right away.
        if (DeviceOwner.isOwner(this)) { prefs.ownerKiosk = enable; DeviceOwner.apply(this, enable); return }
        packageManager.setComponentEnabledSetting(
            homeAlias,
            if (enable) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
            PackageManager.DONT_KILL_APP,
        )
        if (enable) {
            leavingOnPurpose()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this))
                Toast.makeText(this, R.string.kiosk_needs_autostart, Toast.LENGTH_LONG).show()
            // Ask Android to pick a home app; the user chooses Premier Signage and "Always".
            runCatching { startActivity(Intent(Settings.ACTION_HOME_SETTINGS)) }.onFailure {
                startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        }
    }

    // ---------- lifecycle ----------

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        ui.removeCallbacks(regainFocus)
        if (hasFocus) hideSystemBars()
        else if (!dialogOpen) { regainStep = 0; ui.postDelayed(regainFocus, 2_500) }
    }

    override fun onResume() {
        super.onResume()
        isOnScreen = true
        RemoteLock.playerOnScreen = true
        RemoteLock.wantFront = false
        ui.removeCallbacks(comeBack)
        if (hasWindowFocus()) ui.removeCallbacks(regainFocus)
        // Device owner: home screen, locked kiosk, screen always on (see DeviceOwner).
        if (::prefs.isInitialized && !BuildConfig.AMAZON) DeviceOwner.apply(this, prefs.ownerKiosk)
        wake.trySend(Unit)
    }

    override fun onStop() {
        super.onStop()
        isOnScreen = false
        RemoteLock.playerOnScreen = false
        if (!BuildConfig.AMAZON && ::prefs.isInitialized && !isFinishing && !isChangingConfigurations &&
            SystemClock.elapsedRealtime() > leftOnPurposeUntil && SystemClock.elapsedRealtime() > Updater.askingUntil &&
            !(::setup.isInitialized && setup.visibility == View.VISIBLE)) {
            // The sign was covered by another app (YouTube, Netflix, Home…) without Back ×3 / Exit: bring it back.
            RemoteLock.wantFront = true
            comeBackTries = 0
            ui.removeCallbacks(comeBack)
            ui.postDelayed(comeBack, 1_500)
        }
    }

    override fun onPause() {
        super.onPause()
        // Keep unsent plays if the app is closed or the TV turns off.
        if (::prefs.isInitialized) prefs.pendingPlays = if (plays.isEmpty()) null else JSONArray(plays.toList()).toString()
    }

    override fun onDestroy() {
        ui.removeCallbacks(comeBack); ui.removeCallbacks(regainFocus)
        WallLink.onShift = null
        WallLink.stop()
        if (::engine.isInitialized) engine.release()
        if (::overlay.isInitialized) overlay.hide()
        super.onDestroy()
    }

    private fun showCrashScreen(error: String) {
        val msg = "The Premier Signage keeps stopping on this device.\n\n" + error +
            "\n\nApp " + BuildConfig.VERSION_NAME + " · Android " + Build.VERSION.RELEASE + " · " + Build.MANUFACTURER + " " + Build.MODEL +
            "\n\nThis was reported to the portal (Download App page).\nPress OK / Select on the remote to try again."
        val tv = TextView(this).apply {
            text = msg
            setTextColor(0xFFFFFFFF.toInt())
            setBackgroundColor(0xFF7F1D1D.toInt())
            textSize = 20f
            setPadding(60, 60, 60, 60)
            isFocusable = true
            isFocusableInTouchMode = true
            setOnClickListener {
                Prefs(this@MainActivity).clearCrashes()
                recreate()
            }
        }
        setContentView(tv)
        tv.requestFocus()
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    companion object {
        private const val TAG = "SignagePlayer"
    }
}
