package com.signage.player

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.provider.Settings
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent

/**
 * Remote lock (optional; switched on once in the TV's Settings → Accessibility → Premier Signage).
 *
 * The TV handles some remote buttons itself (Home, Netflix, YouTube, Prime Video, Input, Settings…), so the
 * player never sees them and can't stop them. An accessibility service gets every button first: while the
 * player is on screen it swallows all but volume, power, Back and the arrows/OK (those reach the player, which
 * blocks them itself and keeps Back ×3 to exit). Android also lets an app with this service on bring itself
 * back to the front, which kiosk mode uses when another app opens anyway.
 * Not in the Amazon edition (src/amazon/AndroidManifest.xml removes it).
 */
class RemoteLock : AccessibilityService() {
    override fun onServiceConnected() {
        service = this
        // Android restarts this service after an app update (and at power on). It may open apps from the
        // background, so it reopens the player if an update just closed it.
        if (BuildConfig.AMAZON || playerOnScreen) return
        val started = runCatching { Prefs(this).updateStartedAt }.getOrDefault(0L)
        if (started > 0 && System.currentTimeMillis() - started < 30 * 60_000) runCatching {
            startActivity(android.content.Intent(this, MainActivity::class.java).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
    override fun onUnbind(intent: android.content.Intent?): Boolean { if (service === this) service = null; return super.onUnbind(intent) }
    override fun onDestroy() { if (service === this) service = null; super.onDestroy() }
    private var lastLaunch = 0L
    /** Another app came to the front while the sign should be showing: bring the sign back right away. */
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (BuildConfig.AMAZON || event == null || !wantFront || event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        if (pkg == packageName || pkg == "com.android.systemui") return
        val now = android.os.SystemClock.elapsedRealtime()
        if (now < Updater.askingUntil || now - lastLaunch < 1_500) return
        lastLaunch = now
        runCatching {
            startActivity(android.content.Intent(this, MainActivity::class.java)
                .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        }
    }
    override fun onInterrupt() {}

    override fun onKeyEvent(event: KeyEvent): Boolean {
        if (BuildConfig.AMAZON || !playerOnScreen || setupOpen) return false
        return when (event.keyCode) {
            KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE,
            KeyEvent.KEYCODE_POWER, KeyEvent.KEYCODE_SLEEP, KeyEvent.KEYCODE_WAKEUP,
            KeyEvent.KEYCODE_BACK, KeyEvent.KEYCODE_DPAD_UP, KeyEvent.KEYCODE_DPAD_DOWN, KeyEvent.KEYCODE_DPAD_LEFT,
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> false
            else -> true
        }
    }

    companion object {
        @Volatile var service: RemoteLock? = null
        /** Set by the player: it's in front (keys are blocked only then), and whether its setup screen is open. */
        @Volatile var playerOnScreen = false
        @Volatile var setupOpen = false
        /** The sign was covered by another app (not left with Back ×3, Exit or menu settings): bring it back. */
        @Volatile var wantFront = false

        /** Switched on in Settings (the service may take a moment to connect after that). */
        fun isOn(ctx: Context): Boolean = service != null || runCatching {
            (Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: "")
                .split(':').any { it.startsWith(ctx.packageName + "/") }
        }.getOrDefault(false)
    }
}
