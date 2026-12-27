package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackSocketLifecycle
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/**
 * JVM unit tests covering direct WebView recovery fallback HTML rendering,
 * retry bridge origin validation, and idempotent loopback server restart recovery.
 *
 * Author: Tanner
 */
class LoopbackRecoveryFallbackTest {

    @Test
    fun fallbackHtmlRendersVersionEscapingAndRetryBridgeControl() {
        val html = WebViewRecoveryHelper.buildFallbackHtml("2.10.7")
        assertTrue(html.contains("Osmat Edge v2.10.7"))
        assertTrue(html.contains("id='osmat-retry-btn'"))
        assertTrue(html.contains("OsmatAndroidBridge.retryWorkbenchLoad()"))
        assertEquals("http://127.0.0.1/", WebViewRecoveryHelper.FALLBACK_BASE_URL)

        val escaped = WebViewRecoveryHelper.buildFallbackHtml("2.10.7<img src=x onerror=\"alert('x')\"&>")
        assertFalse(escaped.contains("<img"))
        assertTrue(escaped.contains("&lt;img"))
        assertTrue(escaped.contains("&quot;alert(&#39;x&#39;)&quot;&amp;&gt;"))
    }

    @Test
    fun retryOriginValidationAllowsFallbackAndActiveLoopbackAndBlocksExternalOrigins() {
        // Fallback origin allowed when loopback is not yet loaded (boundPort == 0 or already recovered)
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 0,
                boundPort = 0,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 0,
                boundPort = 4391,
            ),
        )

        // Active loopback workbench origin allowed
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = "http://127.0.0.1:4391/index.html?osmat_token=abc",
                loadedLoopbackPort = 4391,
                boundPort = 4391,
            ),
        )

        // Fallback origin rejected once a real loopback port is already loaded
        assertFalse(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 4391,
                boundPort = 4391,
            ),
        )

        // Untrusted / external origins rejected
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("https://evil.example/", loadedLoopbackPort = 0, boundPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("http://127.0.0.1:9999/index.html", loadedLoopbackPort = 0, boundPort = 4391))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("about:blank", loadedLoopbackPort = 0, boundPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin(null, loadedLoopbackPort = 0, boundPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("   ", loadedLoopbackPort = 0, boundPort = 0))
    }

    @Test
    fun ensureLoopbackServerStartedIsIdempotentAndRecoversAfterStop() {
        assertEquals(0, OsmatKeepAliveService.ensureLoopbackServerStarted(null))

        val tempRoot = Files.createTempDirectory("osmat-loopback-recovery-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "recovery-token",
            ).use { server ->
                assertEquals(0, server.boundPort)

                // First start binds an ephemeral port
                val firstPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertTrue("Expected bound port > 0", firstPort > 0)
                assertEquals(firstPort, server.boundPort)
                assertEquals(200, fetchHealthStatus(firstPort))

                // Second call is idempotent and returns the same port without rebinding
                val samePort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertEquals(firstPort, samePort)

                // Simulate failed/stopped socket leaving boundPort == 0, then recover via ensureLoopbackServerStarted
                server.stop()
                assertEquals(0, server.boundPort)

                val recoveredPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertTrue("Expected recovered port > 0", recoveredPort > 0)
                assertEquals(recoveredPort, server.boundPort)
                assertEquals(200, fetchHealthStatus(recoveredPort))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackStartFallsBackToEphemeralPortWhenRequestedPortIsOccupied() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-occupied-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            ServerSocket(0, 8, InetAddress.getByName(LoopbackControlServer.LOOPBACK_HOST)).use { blocker ->
                val occupiedPort = blocker.localPort
                LoopbackControlServer(
                    requestedPort = occupiedPort,
                    assetLoader = { null },
                    configStore = store,
                    posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                    authToken = "occupied-token",
                ).use { server ->
                    val fallbackPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                    assertTrue("Expected fallback port > 0", fallbackPort > 0)
                    assertTrue("Expected fallback port != occupiedPort", fallbackPort != occupiedPort)
                    assertEquals(200, fetchHealthStatus(fallbackPort))
                }
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun surfaceRecoveryPlanAlwaysRecreatesAndShowsFallbackWhenRendererDiesUnderThrottle() {
        // First crash: auto-recover and recreate
        val first = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 10_000L,
            lastRecoveryAtMs = 0L,
            consecutiveRecoveries = 0,
            recreateRequested = true,
            rendererGone = true,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.AUTO_RECOVER, first.mode)
        assertTrue(first.recreateWebView)
        assertEquals(1, first.nextConsecutiveRecoveries)
        assertEquals(10_000L, first.nextLastRecoveryAtMs)

        // Second renderer crash within 2.5s cooldown: still recreate dead WebView and render fallback
        val cooldownCrash = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 11_000L,
            lastRecoveryAtMs = 10_000L,
            consecutiveRecoveries = 1,
            recreateRequested = true,
            rendererGone = true,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.FALLBACK_ONLY, cooldownCrash.mode)
        assertTrue(cooldownCrash.recreateWebView)
        assertEquals(1, cooldownCrash.nextConsecutiveRecoveries)
        assertEquals(10_000L, cooldownCrash.nextLastRecoveryAtMs)

        // Fifth renderer crash within 120s budget window: still recreate dead WebView and render fallback
        val budgetExhaustedCrash = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 50_000L,
            lastRecoveryAtMs = 10_000L,
            consecutiveRecoveries = WebViewRecoveryHelper.MAX_CONSECUTIVE_RECOVERIES,
            recreateRequested = false,
            rendererGone = true,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.FALLBACK_ONLY, budgetExhaustedCrash.mode)
        assertTrue(budgetExhaustedCrash.recreateWebView)
        assertEquals(WebViewRecoveryHelper.MAX_CONSECUTIVE_RECOVERIES, budgetExhaustedCrash.nextConsecutiveRecoveries)

        // Throttled non-renderer-gone probe (e.g. onResume probe) skips cleanly
        val throttledProbe = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 11_000L,
            lastRecoveryAtMs = 10_000L,
            consecutiveRecoveries = 1,
            recreateRequested = true,
            rendererGone = false,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.SKIP, throttledProbe.mode)
        assertFalse(throttledProbe.recreateWebView)
    }

    @Test
    fun liveLoopbackTargetRequiresPositivePortAndNonBlankToken() {
        val valid = WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, "  tok_live_123  ")
        assertNotNull(valid)
        assertEquals(4391, valid!!.port)
        assertEquals("tok_live_123", valid.token)
        assertEquals("http://127.0.0.1:4391/index.html?osmat_token=tok_live_123", valid.buildBootUrl())

        // Reject null/zero/negative ports and null/blank tokens
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(null, "tok_live_123"))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(0, "tok_live_123"))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(-1, "tok_live_123"))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, null))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, ""))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, "   "))
    }

    @Test
    fun loopbackRecoveryDecisionRejectsStalePortAndTriggersRebindOrRestart() {
        // Bound service with live port and non-blank token loads authenticated loopback target
        val live = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = true,
            hasService = true,
            boundPort = 4391,
            loopbackToken = "live-token",
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.LOAD_LIVE_TARGET, live.action)
        assertEquals(4391, live.target?.port)
        assertEquals("live-token", live.target?.token)

        // Unbound service (service == null) renders fallback immediately and rebinds service
        val unbound = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = false,
            hasService = false,
            boundPort = null,
            loopbackToken = null,
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE, unbound.action)
        assertNull(unbound.target)

        // Bound service with boundPort == 0 renders fallback and restarts loopback server off UI thread
        val stoppedServer = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = true,
            hasService = true,
            boundPort = 0,
            loopbackToken = "live-token",
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER, stoppedServer.action)
        assertNull(stoppedServer.target)

        // Bound service with live port but blank token refuses unauthenticated navigation
        val blankToken = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = true,
            hasService = true,
            boundPort = 4391,
            loopbackToken = "   ",
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_ONLY, blankToken.action)
        assertNull(blankToken.target)
    }

    @Test
    fun packagedWebAssetInterceptionRequiresLiveBoundPortAndBlocksApiOrTraversal() {
        // Never serve assets with 200 OK on DEFAULT_PORT when no live boundPort is active
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = LoopbackControlServer.DEFAULT_PORT,
                rawPath = "/index.html",
                liveBoundPort = 0,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = LoopbackControlServer.DEFAULT_PORT,
                rawPath = "/index.html",
                liveBoundPort = null,
            ),
        )

        // Serves GET packaged assets on the live boundPort
        assertTrue(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/index.html",
                liveBoundPort = 45123,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/assets/app.js",
                liveBoundPort = 45123,
            ),
        )

        // Rejects mismatched ports, non-GET, API routes, and path traversal
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = LoopbackControlServer.DEFAULT_PORT,
                rawPath = "/index.html",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "POST",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/index.html",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/v1/health",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/v3/remote/runners",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/../secret.txt",
                liveBoundPort = 45123,
            ),
        )
    }

    @Test
    fun externalServerSocketCloseClearsBoundPortAndAllowsEnsureLoopbackServerStartedToRebind() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-reclaim-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "reclaim-token",
            ).use { server ->
                val initialPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertTrue("Expected initial bound port > 0", initialPort > 0)
                assertEquals(200, fetchHealthStatus(initialPort))

                // Simulate OS reclaiming/closing the ServerSocket without calling server.stop()
                val rawSocket = server.socketLifecycle.activeServerSocket
                assertNotNull("Expected active ServerSocket", rawSocket)
                rawSocket!!.close()

                val deadline = System.currentTimeMillis() + 2_000L
                while (server.boundPort != 0 && System.currentTimeMillis() < deadline) {
                    Thread.sleep(10L)
                }
                assertEquals("Expected boundPort == 0 after socket death", 0, server.boundPort)
                assertFalse("Expected socketLifecycle.isRunning == false after socket death", server.socketLifecycle.isRunning)

                val reboundPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertTrue("Expected rebound port > 0", reboundPort > 0)
                assertEquals(reboundPort, server.boundPort)
                assertEquals(200, fetchHealthStatus(reboundPort))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun acceptLoopSocketExceptionClosesSocketResetsStateAndAllowsFreshStart() {
        val bindAttempts = AtomicInteger(0)
        var firstSocket: ServerSocket? = null
        val lifecycle = LoopbackSocketLifecycle(
            requestedPort = 0,
            boundAddress = InetAddress.getByName(LoopbackControlServer.LOOPBACK_HOST),
            onClientAccepted = { sock -> runCatching { sock.close() } },
            serverSocketFactory = { port, backlog, addr ->
                if (bindAttempts.incrementAndGet() == 1) {
                    object : ServerSocket(port, backlog, addr) {
                        override fun accept(): Socket {
                            throw SocketException("Simulated OS socket reclaim")
                        }
                    }.also { firstSocket = it }
                } else {
                    ServerSocket(port, backlog, addr)
                }
            },
        )
        try {
            val firstPort = lifecycle.start()
            assertTrue("Expected initial port > 0", firstPort > 0)

            val deadline = System.currentTimeMillis() + 2_000L
            while (lifecycle.boundPort != 0 && System.currentTimeMillis() < deadline) {
                Thread.sleep(10L)
            }
            assertEquals("Expected boundPort == 0 after SocketException", 0, lifecycle.boundPort)
            assertFalse("Expected isRunning == false after SocketException", lifecycle.isRunning)
            assertTrue("Expected failed ServerSocket to be closed in finally", firstSocket?.isClosed == true)

            val reboundPort = lifecycle.start()
            assertTrue("Expected rebound port > 0", reboundPort > 0)
            assertEquals(reboundPort, lifecycle.boundPort)
            assertTrue("Expected isRunning == true after rebind", lifecycle.isRunning)
        } finally {
            lifecycle.stop()
        }
    }

    @Test
    fun resumeProbePreservesLoadingDocumentAndSkipsProbeUntilInitialPageFinishes() {
        val probeJs = WebViewRecoveryHelper.buildResumeProbeJs(backgroundDurationMs = 1_200L)
        assertTrue(probeJs.contains("document.readyState==='loading'"))
        assertTrue(probeJs.contains("return 'loading'"))

        assertEquals(WebViewRecoveryHelper.ResumeProbeOutcome.HEALTHY, WebViewRecoveryHelper.classifyResumeProbeResult("\"ok\""))
        assertEquals(WebViewRecoveryHelper.ResumeProbeOutcome.LOADING, WebViewRecoveryHelper.classifyResumeProbeResult("\"loading\""))
        assertEquals(WebViewRecoveryHelper.ResumeProbeOutcome.LOADING, WebViewRecoveryHelper.classifyResumeProbeResult("loading"))
        assertEquals(WebViewRecoveryHelper.ResumeProbeOutcome.NEEDS_RECOVERY, WebViewRecoveryHelper.classifyResumeProbeResult("\"empty\""))
        assertEquals(WebViewRecoveryHelper.ResumeProbeOutcome.NEEDS_RECOVERY, WebViewRecoveryHelper.classifyResumeProbeResult("\"err\""))
        assertEquals(WebViewRecoveryHelper.ResumeProbeOutcome.NEEDS_RECOVERY, WebViewRecoveryHelper.classifyResumeProbeResult(null))

        // Permission dialog pause/resume while initial load is in-flight must NOT trigger resume probe
        assertFalse(
            WebViewRecoveryHelper.shouldProbeAfterResume(
                pausedAtMs = 1_000L,
                initialLoadStarted = true,
                currentPageFinished = false,
            ),
        )
        // Fresh launch without prior pause must NOT trigger resume probe
        assertFalse(
            WebViewRecoveryHelper.shouldProbeAfterResume(
                pausedAtMs = 0L,
                initialLoadStarted = true,
                currentPageFinished = true,
            ),
        )
        // Post-load pause/resume DOES trigger resume probe
        assertTrue(
            WebViewRecoveryHelper.shouldProbeAfterResume(
                pausedAtMs = 1_000L,
                initialLoadStarted = true,
                currentPageFinished = true,
            ),
        )
    }

    @Test
    fun httpErrorFallbackTriggersOnlyForMainFrameLoopbackNonApiErrors() {
        // Main-frame loopback 404 and 5xx trigger native fallback UI
        assertTrue(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/index.html",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/",
                statusCode = 500,
                activeLoopbackPort = 4391,
            ),
        )

        // Subresource and API (/v1/*, /v3/*) 404/5xx responses are never intercepted as main-frame failures
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = false,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/assets/missing.js",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = false,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/v1/sessions/missing",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/v1/sessions/missing",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/v3/remote/runners/missing",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )

        // Non-error statuses, mismatched ports, inactive port, and external origins are ignored
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/index.html",
                statusCode = 200,
                activeLoopbackPort = 4391,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4392,
                rawPath = "/index.html",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 4391,
                rawPath = "/index.html",
                statusCode = 404,
                activeLoopbackPort = 0,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldFallbackOnHttpError(
                isForMainFrame = true,
                scheme = "https",
                host = "example.com",
                port = 443,
                rawPath = "/index.html",
                statusCode = 404,
                activeLoopbackPort = 4391,
            ),
        )
    }

    @Test
    fun postRestartDecisionSelectsHotSyncReloadOrFallback() {
        // Same port + healthy loopback URL + non-blank token -> hot-sync token without reload
        val hotSync = WebViewRecoveryHelper.resolvePostRestartDecision(
            restartedPort = 4391,
            loopbackToken = "  tok_same_port  ",
            loadedLoopbackPort = 4391,
            currentUrl = "http://127.0.0.1:4391/index.html?osmat_token=old",
        )
        assertEquals(WebViewRecoveryHelper.PostRestartAction.HOT_SYNC_TOKEN, hotSync.action)
        assertEquals(4391, hotSync.target?.port)
        assertEquals("tok_same_port", hotSync.target?.token)

        // Ephemeral port change -> reload onto new authenticated loopback origin
        val ephemeralReload = WebViewRecoveryHelper.resolvePostRestartDecision(
            restartedPort = 45123,
            loopbackToken = "tok_ephemeral",
            loadedLoopbackPort = 4391,
            currentUrl = "http://127.0.0.1:4391/index.html",
        )
        assertEquals(WebViewRecoveryHelper.PostRestartAction.RELOAD_LOOPBACK, ephemeralReload.action)
        assertEquals(45123, ephemeralReload.target?.port)
        assertEquals("tok_ephemeral", ephemeralReload.target?.token)

        // Same port but currently on fallback/unhealthy URL -> reload onto live loopback
        val fallbackReload = WebViewRecoveryHelper.resolvePostRestartDecision(
            restartedPort = 4391,
            loopbackToken = "tok_recover",
            loadedLoopbackPort = 4391,
            currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
        )
        assertEquals(WebViewRecoveryHelper.PostRestartAction.RELOAD_LOOPBACK, fallbackReload.action)
        assertEquals(4391, fallbackReload.target?.port)

        // Failed restart (port <= 0) or blank token -> render asset fallback
        val failedRestart = WebViewRecoveryHelper.resolvePostRestartDecision(
            restartedPort = 0,
            loopbackToken = "tok_recover",
            loadedLoopbackPort = 4391,
            currentUrl = "http://127.0.0.1:4391/index.html",
        )
        assertEquals(WebViewRecoveryHelper.PostRestartAction.LOAD_FALLBACK, failedRestart.action)
        assertNull(failedRestart.target)

        val blankToken = WebViewRecoveryHelper.resolvePostRestartDecision(
            restartedPort = 4391,
            loopbackToken = "   ",
            loadedLoopbackPort = 4391,
            currentUrl = "http://127.0.0.1:4391/index.html",
        )
        assertEquals(WebViewRecoveryHelper.PostRestartAction.LOAD_FALLBACK, blankToken.action)
        assertNull(blankToken.target)
    }

    @Test
    fun loopbackRestartCoordinatorDeduplicatesInFlightRestartsAndGuardsInactiveHost() {
        val coordinator = WebViewRecoveryHelper.LoopbackRestartCoordinator()
        val starts = AtomicInteger(0)
        var pendingCompletion: ((Int) -> Unit)? = null
        val syncedTokens = mutableListOf<String>()
        val reloadedPorts = mutableListOf<Int>()
        val fallbackCount = AtomicInteger(0)

        // First trigger starts async restart; concurrent trigger while in-flight is deduplicated
        val firstStarted = coordinator.restartIfIdle(
            startAsync = { done ->
                starts.incrementAndGet()
                pendingCompletion = done
            },
            isActive = { true },
            resolveDecision = { port ->
                WebViewRecoveryHelper.resolvePostRestartDecision(
                    restartedPort = port,
                    loopbackToken = "tok_hot",
                    loadedLoopbackPort = 4391,
                    currentUrl = "http://127.0.0.1:4391/index.html",
                )
            },
            dispatchOnUi = { it() },
            onHotSync = { syncedTokens.add(it.token) },
            onReload = { reloadedPorts.add(it.port) },
            onFallback = { fallbackCount.incrementAndGet() },
        )
        assertTrue(firstStarted)
        assertTrue(coordinator.isRestartInFlight)

        val duplicateStarted = coordinator.restartIfIdle(
            startAsync = { starts.incrementAndGet() },
            isActive = { true },
            resolveDecision = { WebViewRecoveryHelper.PostRestartDecision(WebViewRecoveryHelper.PostRestartAction.LOAD_FALLBACK) },
            dispatchOnUi = { it() },
            onHotSync = {},
            onReload = {},
            onFallback = { fallbackCount.incrementAndGet() },
        )
        assertFalse("Concurrent restart while in-flight must be ignored", duplicateStarted)
        assertEquals(1, starts.get())

        // Complete first restart on same port -> releases guard and hot-syncs token
        pendingCompletion!!.invoke(4391)
        assertFalse(coordinator.isRestartInFlight)
        assertEquals(listOf("tok_hot"), syncedTokens)
        assertTrue(reloadedPorts.isEmpty())
        assertEquals(0, fallbackCount.get())

        // Subsequent restart after completion is allowed; inactive/stale WebView suppresses UI dispatch
        val secondStarted = coordinator.restartIfIdle(
            startAsync = { done ->
                starts.incrementAndGet()
                done(45123)
            },
            isActive = { false },
            resolveDecision = { port ->
                WebViewRecoveryHelper.resolvePostRestartDecision(
                    restartedPort = port,
                    loopbackToken = "tok_stale",
                    loadedLoopbackPort = 4391,
                    currentUrl = "http://127.0.0.1:4391/index.html",
                )
            },
            dispatchOnUi = { it() },
            onHotSync = { syncedTokens.add(it.token) },
            onReload = { reloadedPorts.add(it.port) },
            onFallback = { fallbackCount.incrementAndGet() },
        )
        assertTrue(secondStarted)
        assertFalse(coordinator.isRestartInFlight)
        assertEquals(2, starts.get())
        assertEquals(listOf("tok_hot"), syncedTokens)
        assertTrue(reloadedPorts.isEmpty())
        assertEquals(0, fallbackCount.get())
    }

    private fun fetchHealthStatus(port: Int): Int {
        Socket(LoopbackControlServer.LOOPBACK_HOST, port).use { socket ->
            socket.soTimeout = 3_000
            val req = "GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            socket.getOutputStream().flush()
            val statusLine = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8)).readLine()
                ?: error("Empty HTTP response from loopback health endpoint")
            return statusLine.split(" ").getOrNull(1)?.toIntOrNull()
                ?: error("Malformed HTTP status line: $statusLine")
        }
    }
}
