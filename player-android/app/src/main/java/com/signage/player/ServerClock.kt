package com.signage.player

import android.os.SystemClock

/**
 * The portal's clock, so the screens of a video wall agree on the time to within a few tens of
 * milliseconds even when their own clocks are off. Each heartbeat gives one sample: the portal's time,
 * taken halfway through the request. Based on the monotonic clock, so a change of the TV's clock
 * doesn't make the wall jump.
 */
object ServerClock {
    /** Portal time minus elapsedRealtime. Until the first heartbeat, the TV's own clock is used. */
    @Volatile private var offset = System.currentTimeMillis() - SystemClock.elapsedRealtime()
    @Volatile private var samples = 0

    /** Video wall on the local network (WallLink): the lead screen's time, which is more precise between the screens. */
    @Volatile private var lanOffset = 0L
    @Volatile private var lanAt = -1L

    /** The wall's time: the lead screen's over the local network while that works, else the portal's. */
    fun now(): Long {
        val e = SystemClock.elapsedRealtime()
        return if (lanAt >= 0 && e - lanAt < 15_000) e + lanOffset else e + offset
    }

    /** The portal's time as this TV knows it (what a lead screen hands out). */
    fun portalNow(): Long = SystemClock.elapsedRealtime() + offset

    /** At least one heartbeat gave the portal's time. */
    val hasPortalTime get() = samples > 0

    fun setLan(o: Long) { lanOffset = o; lanAt = SystemClock.elapsedRealtime() }
    fun clearLan() { lanAt = -1L }

    /** sentAt / receivedAt: elapsedRealtime before and after the request; serverTime: the portal's reply. */
    fun sample(sentAt: Long, receivedAt: Long, serverTime: Long) {
        val rtt = receivedAt - sentAt
        if (serverTime <= 0 || rtt < 0 || rtt > 3_000) return
        val s = serverTime - (sentAt + receivedAt) / 2
        // The first sample is taken as is; later ones are smoothed so one slow request doesn't shift the wall.
        offset = if (samples == 0 || Math.abs(s - offset) > 2_000) s else (offset * 3 + s) / 4
        samples++
    }
}
