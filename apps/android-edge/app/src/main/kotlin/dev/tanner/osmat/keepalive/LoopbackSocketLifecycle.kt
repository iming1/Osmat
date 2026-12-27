package dev.tanner.osmat.keepalive

import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Manages the `127.0.0.1` [ServerSocket] bind, accept loop, and teardown lifecycle for
 * [LoopbackControlServer]. Always resets socket state in a `finally` block when an accept loop
 * exits so a closed or OS-reclaimed socket reports `boundPort == 0` and can be rebound cleanly.
 *
 * Author: Tanner
 */
internal class LoopbackSocketLifecycle(
    private val requestedPort: Int,
    val boundAddress: InetAddress,
    private val onClientAccepted: (Socket) -> Unit,
    private val serverSocketFactory: (port: Int, backlog: Int, addr: InetAddress) -> ServerSocket =
        { port, backlog, addr -> ServerSocket(port, backlog, addr) },
) {
    private val stateLock = Any()
    internal val running = AtomicBoolean(false)

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var acceptThread: Thread? = null

    internal val activeServerSocket: ServerSocket?
        get() = serverSocket

    val isRunning: Boolean
        get() {
            val socket = serverSocket ?: return false
            return running.get() && !socket.isClosed
        }

    val boundPort: Int
        get() {
            if (!running.get()) return 0
            val socket = serverSocket ?: return 0
            val thread = acceptThread ?: return 0
            if (socket.isClosed || !thread.isAlive) return 0
            return socket.localPort.takeIf { it > 0 } ?: 0
        }

    fun start(): Int = synchronized(stateLock) {
        val existingSocket = serverSocket
        val existingThread = acceptThread
        if (running.get() && existingSocket != null && !existingSocket.isClosed && existingThread?.isAlive == true) {
            return existingSocket.localPort
        }
        clearStateLocked(existingSocket, existingThread)
        val socket = try {
            serverSocketFactory(requestedPort, BACKLOG, boundAddress)
        } catch (_: Exception) {
            if (requestedPort != 0) {
                serverSocketFactory(0, BACKLOG, boundAddress)
            } else {
                throw IllegalStateException("Loopback bind failed")
            }
        }
        serverSocket = socket
        running.set(true)
        val thread = Thread({ acceptLoop(socket) }, ACCEPT_THREAD_NAME).apply {
            isDaemon = true
        }
        acceptThread = thread
        thread.start()
        socket.localPort
    }

    fun stop() = synchronized(stateLock) {
        clearStateLocked(serverSocket, acceptThread)
    }

    private fun clearStateLocked(socket: ServerSocket?, thread: Thread?) {
        running.set(false)
        if (serverSocket === socket) {
            serverSocket = null
        }
        if (acceptThread === thread) {
            acceptThread = null
        }
        runCatching { socket?.close() }
        thread?.interrupt()
    }

    private fun acceptLoop(socket: ServerSocket) {
        try {
            while (running.get() && !socket.isClosed && serverSocket === socket) {
                try {
                    val client = socket.accept()
                    try {
                        onClientAccepted(client)
                    } catch (_: RejectedExecutionException) {
                        runCatching { client.close() }
                    } catch (_: Throwable) {
                        runCatching { client.close() }
                        if (!running.get() || serverSocket !== socket) break
                    }
                } catch (_: SocketException) {
                    break
                } catch (_: Exception) {
                    if (!running.get() || socket.isClosed || serverSocket !== socket) break
                }
            }
        } finally {
            releaseSocketInstance(socket)
        }
    }

    private fun releaseSocketInstance(socket: ServerSocket) {
        runCatching { socket.close() }
        synchronized(stateLock) {
            if (serverSocket === socket) {
                running.set(false)
                serverSocket = null
                if (acceptThread === Thread.currentThread()) {
                    acceptThread = null
                }
            }
        }
    }

    companion object {
        private const val BACKLOG = 64
        private const val ACCEPT_THREAD_NAME = "osmat-loopback-accept"
    }
}
