package com.signage.player

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Process
import kotlin.system.exitProcess

/**
 * Restarts the player app reliably.
 *
 * Android 10+ blocks an app that is no longer on screen from opening itself again, so
 * "close, then reopen with an alarm" leaves the TV on the home screen. Instead this small,
 * invisible screen runs in its own process: it is started while the player is still on
 * screen (allowed), ends the player's process, opens the player again (allowed, because
 * this screen is now in front), then closes itself.
 */
class Restarter : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pid = intent.getIntExtra(EXTRA_PID, -1)
        if (pid > 0 && pid != Process.myPid()) runCatching { Process.killProcess(pid) }
        // Give the old process a moment to go away so the new start gets a fresh one.
        window.decorView.postDelayed({
            runCatching {
                startActivity(
                    Intent(this, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
                )
            }
            finish()
            Runtime.getRuntime().exit(0)
        }, 400)
    }

    companion object {
        private const val EXTRA_PID = "pid"

        /** Call from the player's process while it is on screen. Does not return. */
        fun restart(ctx: Context): Nothing {
            // Backup in case the helper can't start (it normally cancels nothing; the new start replaces the task).
            runCatching { SignageApp.scheduleRestart(ctx, 4_000) }
            runCatching {
                ctx.startActivity(
                    Intent(ctx, Restarter::class.java)
                        .putExtra(EXTRA_PID, Process.myPid())
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                )
            }
            if (ctx is Activity) runCatching { ctx.finishAffinity() }
            Process.killProcess(Process.myPid())
            exitProcess(0)
        }
    }
}
