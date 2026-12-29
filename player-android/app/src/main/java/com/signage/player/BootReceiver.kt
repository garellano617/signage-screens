package com.signage.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

/** Opens the player when the TV/box powers on or the app is updated. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Log.i("BootReceiver", "Starting player after ${intent.action}")
        val launch = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        // Backup timer first: Android 10+ may block the start below without any error. The player cancels it once open.
        runCatching { SignageApp.scheduleRestart(context, 8_000) }
        runCatching { context.startActivity(launch) }
        // With the remote lock on, its service reconnects after an update and opens the player too (RemoteLock).
        RemoteLock.service?.let { svc -> runCatching { svc.startActivity(launch) } }
    }
}
