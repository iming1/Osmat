package dev.tanner.osmat

import android.content.Intent
import dev.tanner.osmat.keepalive.DeepLinkAccountFence
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Unit and loopback integration tests verifying Android deep-link account fencing,
 * history-launch intent filtering, and trusted-origin WebView JS dispatch guards.
 *
 * Author: Tanner
 */
class AndroidDeepLinkAccountFencingTest {

    private val testOwner = Any()

    @Before
    fun setUp() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatNotificationHelper.activeSessionKey = ""
        DeepLinkAccountFence.unregisterResetHook(testOwner)
    }

    @After
    fun tearDown() {
        DeepLinkAccountFence.unregisterResetHook(testOwner)
        OsmatNotificationHelper.activeSessionKey = ""
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `quiesceAgentHubAccountState clears active, pending, and floating deep-link keys on account switch and logout`() {
        val tempRoot = Files.createTempDirectory("osmat-deeplink-fence-").toFile()
        val failNextLogin = AtomicBoolean(false)
        val mockGateway = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                client.use { sock ->
                    val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                    val reqLine = reader.readLine() ?: return@use
                    var contentLen = 0
                    while (true) {
                        val h = reader.readLine() ?: break
                        if (h.isEmpty()) break
                        if (h.startsWith("Content-Length:", ignoreCase = true)) {
                            contentLen = h.substringAfter(':').trim().toIntOrNull() ?: 0
                        }
                    }
                    if (contentLen > 0) reader.read(CharArray(contentLen), 0, contentLen)
                    val (status, extraHdr, body) = when {
                        reqLine.startsWith("POST /v1/auth/login ") && failNextLogin.get() ->
                            Triple("401 Unauthorized", "", """{"ok":false,"error":"invalid_credentials"}""")
                        reqLine.startsWith("POST /v1/auth/login ") ->
                            Triple(
                                "200 OK",
                                "Set-Cookie: agent_pulse_session=cookie_acct_b; Path=/; HttpOnly\r\n",
                                """{"ok":true}""",
                            )
                        else -> Triple("404 Not Found", "", """{"ok":false}""")
                    }
                    val bytes = body.toByteArray(StandardCharsets.UTF_8)
                    val resp = "HTTP/1.1 $status\r\nContent-Type: application/json\r\n${extraHdr}Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    sock.getOutputStream().write(bytes)
                    sock.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }

        var pendingDeepLinkSessionKey: String? = null
        var floatingSessionKey = ""
        DeepLinkAccountFence.registerResetHook(testOwner) {
            pendingDeepLinkSessionKey = null
            floatingSessionKey = ""
        }

        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            storageDir = File(tempRoot, "store"),
        )
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()

                fun post(path: String, jsonBody: String): Int {
                    val conn = (URI("${server.baseUrl}$path").toURL().openConnection() as HttpURLConnection).apply {
                        requestMethod = "POST"
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json")
                        server.authToken?.let { setRequestProperty("X-Osmat-Token", it) }
                    }
                    conn.outputStream.use { it.write(jsonBody.toByteArray(StandardCharsets.UTF_8)) }
                    return conn.responseCode
                }

                fun seedKeys(tag: String) {
                    pendingDeepLinkSessionKey = "ah:pc-a::pending-$tag"
                    floatingSessionKey = "ah:pc-a::float-$tag"
                    OsmatNotificationHelper.activeSessionKey = "ah:pc-a::active-$tag"
                }

                // 1. /v1/config auth change clears all three keys and prevents WebView recovery revival
                seedKeys("1")
                assertEquals(200, post("/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-a"}"""))
                assertNull(pendingDeepLinkSessionKey)
                assertEquals("", floatingSessionKey)
                assertEquals("", OsmatNotificationHelper.activeSessionKey)
                assertNull(
                    WebViewRecoveryHelper.resolveRecoverySessionKey(
                        pendingDeepLinkSessionKey,
                        floatingSessionKey,
                        OsmatNotificationHelper.activeSessionKey,
                    ),
                )

                // 2. CF-only /v1/config update preserves existing deep-link/session keys
                seedKeys("2")
                assertEquals(200, post("/v1/config", """{"agentHubCfClientId":"cf-id","agentHubCfClientSecret":"cf-sec"}"""))
                assertEquals("ah:pc-a::pending-2", pendingDeepLinkSessionKey)
                assertEquals("ah:pc-a::float-2", floatingSessionKey)
                assertEquals("ah:pc-a::active-2", OsmatNotificationHelper.activeSessionKey)

                // 3. Failed /v1/agenthub/login (401) preserves existing deep-link/session keys
                failNextLogin.set(true)
                assertEquals(401, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"bad@example.com","password":"wrong"}"""))
                assertEquals("ah:pc-a::pending-2", pendingDeepLinkSessionKey)
                assertEquals("ah:pc-a::float-2", floatingSessionKey)
                assertEquals("ah:pc-a::active-2", OsmatNotificationHelper.activeSessionKey)

                // 4. Successful /v1/agenthub/login clears all three keys
                failNextLogin.set(false)
                assertEquals(200, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"b@example.com","password":"pw"}"""))
                assertNull(pendingDeepLinkSessionKey)
                assertEquals("", floatingSessionKey)
                assertEquals("", OsmatNotificationHelper.activeSessionKey)

                // 5. /v1/agenthub/logout clears all three keys
                seedKeys("3")
                assertEquals(200, post("/v1/agenthub/logout", "{}"))
                assertNull(pendingDeepLinkSessionKey)
                assertEquals("", floatingSessionKey)
                assertEquals("", OsmatNotificationHelper.activeSessionKey)
            }
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `captureSessionKey ignores FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY intents`() {
        var pendingKey: String? = "existing_key"
        var extracted = false
        val evaluated = mutableListOf<String>()

        val result = DeepLinkAccountFence.captureSessionKey(
            intentFlags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY,
            extractKey = {
                extracted = true
                "ah:pc-1::stale-recents"
            },
            dispatchNow = true,
            setPendingKey = { pendingKey = it },
            getPendingKey = { pendingKey },
            currentWebViewUrl = { "http://127.0.0.1:4391/index.html?osmat_token=abc" },
            loadedLoopbackPort = { 4391 },
            postDispatch = { it() },
            evaluateJs = { evaluated.add(it) },
        )

        assertNull(result)
        assertFalse(extracted)
        assertEquals("existing_key", pendingKey)
        assertTrue(evaluated.isEmpty())
    }

    @Test
    fun `captureSessionKey blocks evaluateJavascript on untrusted or fallback origins while keeping key queued`() {
        var pendingKey: String? = null
        val evaluated = mutableListOf<String>()

        // Untrusted remote URL must not receive evaluateJavascript, but pendingKey stays queued
        val untrustedResult = DeepLinkAccountFence.captureSessionKey(
            intentFlags = Intent.FLAG_ACTIVITY_SINGLE_TOP,
            extractKey = { "ah:pc-1::hub-77" },
            dispatchNow = true,
            setPendingKey = { pendingKey = it },
            getPendingKey = { pendingKey },
            currentWebViewUrl = { "https://evil.example.com/phish" },
            loadedLoopbackPort = { 4391 },
            postDispatch = { it() },
            evaluateJs = { evaluated.add(it) },
        )
        assertEquals("ah:pc-1::hub-77", untrustedResult)
        assertEquals("ah:pc-1::hub-77", pendingKey)
        assertTrue(evaluated.isEmpty())

        // Fallback origin (loadedLoopbackPort == 0, http://127.0.0.1/) must also block evaluateJavascript
        pendingKey = null
        val fallbackResult = DeepLinkAccountFence.captureSessionKey(
            intentFlags = Intent.FLAG_ACTIVITY_SINGLE_TOP,
            extractKey = { "ah:pc-1::hub-88" },
            dispatchNow = true,
            setPendingKey = { pendingKey = it },
            getPendingKey = { pendingKey },
            currentWebViewUrl = { WebViewRecoveryHelper.FALLBACK_BASE_URL },
            loadedLoopbackPort = { 0 },
            postDispatch = { it() },
            evaluateJs = { evaluated.add(it) },
        )
        assertEquals("ah:pc-1::hub-88", fallbackResult)
        assertEquals("ah:pc-1::hub-88", pendingKey)
        assertTrue(evaluated.isEmpty())

        // Trusted loopback origin dispatches JS
        val trustedResult = DeepLinkAccountFence.captureSessionKey(
            intentFlags = Intent.FLAG_ACTIVITY_SINGLE_TOP,
            extractKey = { "ah:pc-1::hub-99" },
            dispatchNow = true,
            setPendingKey = { pendingKey = it },
            getPendingKey = { pendingKey },
            currentWebViewUrl = { "http://127.0.0.1:4391/index.html?osmat_token=abc" },
            loadedLoopbackPort = { 4391 },
            postDispatch = { it() },
            evaluateJs = { evaluated.add(it) },
        )
        assertEquals("ah:pc-1::hub-99", trustedResult)
        assertEquals(1, evaluated.size)
        assertEquals(OsmatNotificationHelper.buildDeepLinkJs("ah:pc-1::hub-99"), evaluated.single())
    }

    @Test
    fun `resetForAccountSwitch cancels queued UI dispatch and stale owner unregister does not clobber newer hook`() {
        var pendingKey: String? = null
        val queuedActions = mutableListOf<() -> Unit>()
        val evaluated = mutableListOf<String>()

        val ownerA = Any()
        val ownerB = Any()
        DeepLinkAccountFence.registerResetHook(ownerA) { error("stale ownerA hook should be replaced") }
        DeepLinkAccountFence.registerResetHook(ownerB) { pendingKey = null }
        // Unregistering stale ownerA must leave ownerB intact
        DeepLinkAccountFence.unregisterResetHook(ownerA)

        DeepLinkAccountFence.captureSessionKey(
            intentFlags = 0,
            extractKey = { "ah:pc-a::hub-race" },
            dispatchNow = true,
            setPendingKey = { pendingKey = it },
            getPendingKey = { pendingKey },
            currentWebViewUrl = { "http://127.0.0.1:4391/index.html" },
            loadedLoopbackPort = { 4391 },
            postDispatch = { queuedActions.add(it) },
            evaluateJs = { evaluated.add(it) },
        )
        assertEquals("ah:pc-a::hub-race", pendingKey)
        assertEquals(1, queuedActions.size)

        // Account switch happens before the posted UI runnable executes
        DeepLinkAccountFence.resetForAccountSwitch()
        assertNull(pendingKey)

        // Running the queued UI runnable now must NOT evaluateJavascript
        queuedActions.forEach { it() }
        assertTrue(evaluated.isEmpty())

        DeepLinkAccountFence.unregisterResetHook(ownerB)
    }
}
