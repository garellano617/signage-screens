package com.signage.player

import android.content.Context
import android.net.wifi.WifiManager
import android.os.SystemClock
import android.util.Log
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface

/**
 * Video wall sync over the local network.
 *
 * Every screen of a wall still gets the time from the portal (ServerClock). On top of that, the screens find each
 * other on the local network (a small "hello" broadcast every 2 seconds) and agree on a leader: the top-left screen
 * that has the portal's time. The others ask the leader for its time once a second over the local network and keep
 * the quickest answers, which is usually accurate to a few milliseconds (the internet adds tens of milliseconds).
 *
 * If the screens can't see each other (different networks, or Wi-Fi that keeps devices apart), nothing changes:
 * each screen keeps using the portal's time as before. Only the wall's own screens are listened to (same portal,
 * same wall), and an answer far from the portal's time is ignored, so a stray device can't throw the wall off.
 */
object WallLink {
    private const val TAG = "WallLink"
    private const val PORT = 47810
    private const val MAGIC = "PSW1"

    private class Peer(val id: String, val tile: Int, val synced: Boolean, val addr: InetAddress, var seen: Long)
    private class Sample(val rtt: Long, val offset: Long)

    @Volatile private var thread: Thread? = null
    @Volatile private var socket: DatagramSocket? = null
    private var lock: WifiManager.MulticastLock? = null

    /** Shown on the screen's page in the portal. */
    @Volatile var status = ""
    /** Called (off the main thread) when this screen's wall time moved noticeably, so the effects page can follow. */
    @Volatile var onShift: (() -> Unit)? = null

    fun start(ctx: Context, wall: Wall, deviceId: String, serverUrl: String) {
        stop()
        val key = "${serverUrl.trimEnd('/').lowercase().hashCode()}:${wall.id}"
        val tile = wall.row * wall.cols + wall.col
        status = "Looking for the other screens on the local network…"
        runCatching {
            lock = (ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)
                ?.createMulticastLock("signage-wall")?.apply { setReferenceCounted(false); acquire() }
        }
        val t = Thread({ loop(key, deviceId, tile) }, "wall-link")
        t.isDaemon = true
        thread = t
        t.start()
    }

    fun stop() {
        thread?.interrupt(); thread = null
        runCatching { socket?.close() }; socket = null
        runCatching { lock?.release() }; lock = null
        ServerClock.clearLan()
        status = ""
    }

    private fun loop(key: String, me: String, myTile: Int) {
        val sock = try {
            DatagramSocket(null).apply { reuseAddress = true; broadcast = true; soTimeout = 200; bind(InetSocketAddress(PORT)) }
        } catch (e: Exception) {
            Log.w(TAG, "Can't open the local network port", e)
            status = "Local network sync unavailable (${e.javaClass.simpleName}); using the portal's time"
            return
        }
        socket = sock
        val peers = HashMap<String, Peer>()
        val samples = ArrayDeque<Sample>()
        var nextHello = 0L
        var nextPing = 0L
        var lastApplied: Long? = null
        val buf = ByteArray(512)
        try {
            while (!Thread.currentThread().isInterrupted) {
                val now = SystemClock.elapsedRealtime()
                peers.values.removeAll { now - it.seen > 7_000 }
                val leader = (peers.values.filter { it.synced } + if (ServerClock.hasPortalTime) listOf(null) else emptyList())
                    .minWithOrNull(compareBy({ it?.tile ?: myTile }, { it?.id ?: me }))
                if (now >= nextHello) {
                    nextHello = now + 2_000
                    hello(sock, "H|$key|$me|$myTile|${if (ServerClock.hasPortalTime) 1 else 0}")
                }
                if (leader != null && now >= nextPing) {
                    // A few quick ones at the start, then one a second.
                    nextPing = now + if (samples.size < 5) 200 else 1_000
                    send(sock, "P|$key|$me|${SystemClock.elapsedRealtime()}", leader.addr)
                }
                if (leader == null) {
                    samples.clear(); lastApplied = null
                    ServerClock.clearLan()
                    status = if (peers.isEmpty()) "Using the portal's time (no other screens of this wall seen on the local network)"
                    else "Local network: this screen leads the wall (${peers.size} other screen${if (peers.size == 1) "" else "s"} follow it)"
                }
                // Receive until the next thing to send.
                try {
                    val pk = DatagramPacket(buf, buf.size)
                    sock.receive(pk)
                    val got = SystemClock.elapsedRealtime()
                    val f = String(pk.data, 0, pk.length, Charsets.UTF_8).split('|')
                    if (f.size < 4 || f[0] != MAGIC || f[2] != key || f[3] == me) continue
                    when (f[1]) {
                        "H" -> if (f.size >= 6) {
                            val p = peers[f[3]]
                            if (p != null && p.addr == pk.address) { p.seen = got; continue }
                            peers[f[3]] = Peer(f[3], f[4].toIntOrNull() ?: 9999, f[5] == "1", pk.address, got)
                        }
                        // Someone asks for our time: answer with the portal's time as this screen knows it.
                        "P" -> if (f.size >= 5) send(sock, "R|$key|$me|${f[4]}|${ServerClock.portalNow()}", pk.address)
                        "R" -> if (f.size >= 6 && leader != null && f[3] == leader.id) {
                            val sent = f[4].toLongOrNull() ?: continue
                            val theirs = f[5].toLongOrNull() ?: continue
                            val rtt = got - sent
                            if (rtt < 0 || rtt > 150) continue
                            val off = theirs - (sent + got) / 2
                            // Far from the portal's time: not trusted.
                            if (Math.abs((off + SystemClock.elapsedRealtime()) - ServerClock.portalNow()) > 1_500) continue
                            samples.addLast(Sample(rtt, off))
                            while (samples.size > 12) samples.removeFirst()
                            val best = samples.minByOrNull { it.rtt } ?: continue
                            ServerClock.setLan(best.offset)
                            val before = lastApplied
                            lastApplied = best.offset
                            if (before == null || Math.abs(before - best.offset) > 8) onShift?.invoke()
                            status = "Local network: in step with the top-left screen (±${(best.rtt + 1) / 2} ms)"
                        }
                    }
                } catch (_: java.net.SocketTimeoutException) {
                }
            }
        } catch (e: Exception) {
            if (!Thread.currentThread().isInterrupted) Log.w(TAG, "Local network sync stopped", e)
        } finally {
            runCatching { sock.close() }
            ServerClock.clearLan()
        }
    }

    private fun send(sock: DatagramSocket, body: String, to: InetAddress) {
        val b = "$MAGIC|$body".toByteArray(Charsets.UTF_8)
        runCatching { sock.send(DatagramPacket(b, b.size, to, PORT)) }
    }

    /** To everyone on this TV's networks (each network's own broadcast address, and the general one). */
    private fun hello(sock: DatagramSocket, body: String) {
        val targets = LinkedHashSet<InetAddress>()
        runCatching {
            for (ni in NetworkInterface.getNetworkInterfaces()) {
                if (!ni.isUp || ni.isLoopback) continue
                for (a in ni.interfaceAddresses) a.broadcast?.let { targets += it }
            }
        }
        runCatching { targets += InetAddress.getByName("255.255.255.255") }
        for (t in targets) send(sock, body, t)
    }
}
