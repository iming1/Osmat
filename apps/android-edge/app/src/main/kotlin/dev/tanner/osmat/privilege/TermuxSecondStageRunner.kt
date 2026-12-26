package dev.tanner.osmat.privilege

import java.io.File
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

/**
 * Bounded-output, tree-reaping runner for Termux second-stage bootstrap scripts.
 *
 * Author: Tanner
 */
internal object TermuxSecondStageRunner {

    internal const val DEFAULT_TAIL_BYTES = 4 * 1024
    internal const val DEFAULT_EXCERPT_CHARS = 512
    private const val READER_JOIN_TIMEOUT_MS = 200L
    private const val READER_INTERRUPT_JOIN_MS = 50L

    fun run(
        bash: File,
        secondStage: File,
        workDir: File,
        env: Map<String, String>,
        timeoutSeconds: Long,
        maxTailBytes: Int = DEFAULT_TAIL_BYTES,
    ): String? = try {
        if (!workDir.exists()) runCatching { workDir.mkdirs() }
        val pb = ProcessBuilder(bash.absolutePath, secondStage.absolutePath)
        pb.directory(workDir)
        pb.redirectErrorStream(true)
        pb.environment().putAll(env)
        val proc = pb.start()
        runCatching { proc.outputStream.close() }

        val tail = BoundedTailBuffer(maxTailBytes)
        val readerThread = Thread(
            {
                val buf = ByteArray(4096)
                runCatching {
                    proc.inputStream.use { input ->
                        while (!Thread.currentThread().isInterrupted) {
                            val read = input.read(buf)
                            if (read < 0) break
                            if (read > 0) tail.append(buf, 0, read)
                        }
                    }
                }
            },
            "osmat-termux-stage2-io",
        ).apply {
            isDaemon = true
            start()
        }

        val finished = try {
            proc.waitFor(timeoutSeconds, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            ProcessTreeReaper.terminateProcessTree(proc)
            cleanupReader(proc, readerThread)
            return "Termux second-stage setup interrupted: ${e.message ?: "cancelled"}"
        }

        if (!finished) {
            ProcessTreeReaper.terminateProcessTree(proc)
            cleanupReader(proc, readerThread)
            appendTail("Termux second-stage setup timed out after ${timeoutSeconds}s.", tail)
        } else {
            cleanupReader(proc, readerThread)
            val exitCode = proc.exitValue()
            if (exitCode != 0) {
                appendTail("Termux second-stage setup failed with exit code $exitCode.", tail)
            } else {
                null
            }
        }
    } catch (e: Exception) {
        "Termux second-stage setup failed: ${e.message ?: e::class.java.simpleName}"
    }

    private fun appendTail(baseMessage: String, tail: BoundedTailBuffer): String {
        val excerpt = sanitizeTailExcerpt(tail.snapshotText())
        return if (excerpt.isEmpty()) baseMessage else "$baseMessage Output tail: $excerpt"
    }

    private fun cleanupReader(proc: Process, readerThread: Thread) {
        runCatching { readerThread.join(READER_JOIN_TIMEOUT_MS) }
        runCatching { proc.inputStream.close() }
        if (readerThread.isAlive) {
            readerThread.interrupt()
            runCatching { readerThread.join(READER_INTERRUPT_JOIN_MS) }
        }
    }

    internal fun sanitizeTailExcerpt(raw: String, maxChars: Int = DEFAULT_EXCERPT_CHARS): String {
        if (raw.isBlank() || maxChars <= 0) return ""
        val cleaned = StringBuilder(minOf(raw.length, maxChars * 2))
        for (ch in raw) {
            when {
                ch == '\r' || ch == '\n' -> cleaned.append('\n')
                ch == '\t' -> cleaned.append(' ')
                ch.code in 0x20..0x7E || ch.code >= 0xA0 -> cleaned.append(ch)
            }
        }
        val joined = cleaned.toString()
            .lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .joinToString(" | ")
        if (joined.isEmpty()) return ""
        if (joined.length <= maxChars) return joined
        return if (maxChars > 3) "..." + joined.takeLast(maxChars - 3) else joined.takeLast(maxChars)
    }

    internal class BoundedTailBuffer(val maxBytes: Int = DEFAULT_TAIL_BYTES) {
        init {
            require(maxBytes > 0) { "maxBytes must be positive" }
        }

        private val ring = ByteArray(maxBytes)
        private var writePos = 0
        private var size = 0
        private var truncated = false

        @Synchronized
        fun append(src: ByteArray, offset: Int = 0, length: Int = src.size - offset) {
            if (length <= 0) return
            if (length >= maxBytes) {
                System.arraycopy(src, offset + length - maxBytes, ring, 0, maxBytes)
                writePos = 0
                size = maxBytes
                truncated = true
                return
            }
            val firstPart = minOf(length, maxBytes - writePos)
            System.arraycopy(src, offset, ring, writePos, firstPart)
            val remaining = length - firstPart
            if (remaining > 0) {
                System.arraycopy(src, offset + firstPart, ring, 0, remaining)
            }
            writePos = (writePos + length) % maxBytes
            if (size + length > maxBytes) {
                size = maxBytes
                truncated = true
            } else {
                size += length
            }
        }

        @Synchronized
        fun snapshotBytes(): ByteArray {
            if (size == 0) return ByteArray(0)
            if (size < maxBytes) return ring.copyOf(size)
            val out = ByteArray(maxBytes)
            val firstPart = maxBytes - writePos
            System.arraycopy(ring, writePos, out, 0, firstPart)
            System.arraycopy(ring, 0, out, firstPart, writePos)
            return out
        }

        @Synchronized
        fun snapshotText(): String {
            val bytes = snapshotBytes()
            if (bytes.isEmpty()) return ""
            var start = 0
            if (truncated) {
                while (start < bytes.size && start < 3 && (bytes[start].toInt() and 0xC0) == 0x80) {
                    start++
                }
            }
            return String(bytes, start, bytes.size - start, StandardCharsets.UTF_8)
        }
    }
}
