package dev.tanner.osmat

import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuDisplayInspector
import dev.tanner.osmat.privilege.ShizukuRuntimeProbe
import dev.tanner.osmat.privilege.ShizukuShellUserService
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import rikka.shizuku.Shizuku
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import android.content.ServiceConnection
import android.content.pm.PackageManager

/**
 * Regression tests for streaming `dumpsys activity activities` filtering in
 * [ShizukuShellUserService], `stdoutTruncated` propagation in [ShizukuBinderManager],
 * and fail-closed Display 0 inspection with [CashierHardFence] precedence in [ShizukuStepExecutor].
 *
 * Author: Tanner
 */
class ShizukuActivityDumpStreamFilterTest {

    private fun armedController(): ShizukuController {
        val kp: KeyPair = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val controller = ShizukuController(hardwarePublicKeyProvider = { kp.public })
        val challenge = controller.issueArmChallenge()
        val sig = Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(challenge.challengeBytes)
            sign()
        }.joinToString("") { "%02x".format(it) }
        assertTrue(controller.armWithSignature(sig))
        return controller
    }

    private fun stubBinderManager(): ShizukuBinderManager {
        val probe = object : ShizukuRuntimeProbe {
            override fun isPackageInstalled() = true
            override fun pingBinder() = false
            override fun getVersion() = 13
            override fun getUid() = 2000
            override fun isPreV11() = false
            override fun checkSelfPermission() = PackageManager.PERMISSION_DENIED
            override fun requestPermission(requestCode: Int) {}
            override fun bindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection) = false
            override fun unbindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection, remove: Boolean) {}
            override fun registerListeners(
                onBinderReceived: Shizuku.OnBinderReceivedListener,
                onBinderDead: Shizuku.OnBinderDeadListener,
                onPermissionResult: Shizuku.OnRequestPermissionResultListener,
            ) {}
        }
        return ShizukuBinderManager(context = null, probe = probe)
    }

    private fun fakeBackend(
        controller: ShizukuController,
        activeDisplay: () -> Int? = { null },
        xmlProvider: () -> ShizukuBinderManager.ShizukuXmlDumpResult,
        screenshotProvider: (Int) -> ByteArray = { byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02) },
        onExec: (List<String>) -> ShizukuBinderManager.ShizukuExecResult,
    ): ShizukuStepExecutor.StepBackend = object : ShizukuStepExecutor.StepBackend {
        override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
            installed = true,
            binderAlive = true,
            version = 13,
            uid = 2000,
            privilegeMode = "adb_shell",
            permissionGranted = true,
            serviceBound = true,
            armed = controller.isArmed,
            armMode = controller.armMode,
            keyguardLocked = false,
            virtualDisplayId = activeDisplay(),
            lastError = null,
        )

        override suspend fun dumpUiXml(displayId: Int) = xmlProvider()
        override suspend fun captureScreenshotBytes(displayId: Int) = screenshotProvider(displayId)
        override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) = onExec(argv)
        override suspend fun setClipboardText(text: String) = true
        override fun resolveLaunchComponent(query: String) = "com.taobao.taobao" to "com.taobao.taobao/.TBMainActivity"
        override fun displaySize(displayId: Int) = if (displayId > 0) 720 to 1280 else 1080 to 2400
        override fun activeDisplayId(): Int? = activeDisplay()
    }

    private val safeTaobaoXml =
        """<hierarchy><node text="搜索商品" class="android.widget.Button" package="com.taobao.taobao" clickable="true" enabled="true" bounds="[100,200][300,280]" /></hierarchy>"""

    private val validDisplay0Dump = """
        Display #0 (type BUILT_IN):
          topResumedActivity=ActivityRecord{11a u0 com.taobao.taobao/.TBMainActivity t10}
    """.trimIndent()

    @Test
    fun streamFilter_handlesOver512KiBRawActivityDumpAndPreservesMultiDisplayComponents() = runTest {
        val rawDump = buildString(620 * 1024) {
            appendLine("ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)")
            appendLine("Display #0 (activities from top to bottom):")
            // Over 540 KiB of noisy historical task records before the resumed markers and Display #2.
            for (i in 1..4200) {
                appendLine("  * Hist #$i: ActivityRecord{h$i u0 com.example.history/.DetailActivity$i t$i} state=STOPPED visible=false config={1.0 460mcc00mnc zh_CN ldltr sw411dp w411dp h891dp}")
            }
            appendLine("  ResumedActivity: ActivityRecord{s1 u0 com.android.settings/.Settings t42}")
            appendLine("  topResumedActivity=ActivityRecord{t1 u0 com.taobao.taobao/.TBMainActivity t41}")
            appendLine("  mFocusedApp=ActivityRecord{t1 u0 com.taobao.taobao/.TBMainActivity t41}")
            for (i in 1..400) {
                appendLine("  * TaskRecord{noise$i} affinity=com.example.noise$i stackId=1")
            }
            appendLine("Display #2 (activities from top to bottom):")
            appendLine("  topResumedActivity=ActivityRecord{v2 u0 com.example.reader/.ReaderActivity t88}")
            appendLine("  mResumedActivity: ActivityRecord{v3 u0 com.example.notes/.NoteActivity t89}")
        }
        val rawBytes = rawDump.toByteArray(Charsets.UTF_8)
        assertTrue("Fixture must exceed 512 KiB (actual=${rawBytes.size})", rawBytes.size > 512 * 1024)

        val drained = ShizukuShellUserService.drainStreamBounded(
            stream = ByteArrayInputStream(rawBytes),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = ShizukuDisplayInspector::isActivityDumpRelevantLine,
        )
        assertFalse("Filtered >512 KiB dump should not truncate", drained.truncated)
        assertTrue("Filtered output should be compact", drained.bytes.size < 4096)

        val rawJson = ShizukuShellUserService.encodeExecResult(exitCode = 0, stdout = drained)
        val parsedExec = stubBinderManager().parseExecJson(rawJson)
        assertTrue(parsedExec.ok)
        assertFalse(parsedExec.stdoutTruncated)

        val display0 = ShizukuDisplayInspector.parseVisibleComponentsForDisplay(parsedExec.stdout, 0)
        assertEquals(
            listOf(
                "com.taobao.taobao" to "com.taobao.taobao/com.taobao.taobao.TBMainActivity",
                "com.android.settings" to "com.android.settings/com.android.settings.Settings",
            ),
            display0,
        )
        val display2 = ShizukuDisplayInspector.parseVisibleComponentsForDisplay(parsedExec.stdout, 2)
        assertEquals(
            listOf(
                "com.example.reader" to "com.example.reader/com.example.reader.ReaderActivity",
                "com.example.notes" to "com.example.notes/com.example.notes.NoteActivity",
            ),
            display2,
        )

        // End-to-end VirtualDisplay observation succeeds with filtered >512 KiB dump.
        val controller = armedController()
        val executor = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                controller = controller,
                activeDisplay = { 2 },
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeTaobaoXml) },
                onExec = { parsedExec },
            ),
            controller = controller,
            settleDelayMs = 0L,
        )
        val vdObs = executor.observeScreen(displayMode = ShizukuStepExecutor.MODE_VIRTUAL_DISPLAY)
        assertEquals(true, vdObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("OK", vdObs["code"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun shellUserService_reportsStdoutTruncatedAndDrainsFullPipeWithoutBlocking() {
        val manager = stubBinderManager()

        // 1. Command matcher detects dumpsys activity activities with or without flags, ignores others.
        assertTrue(ShizukuShellUserService.isActivityActivitiesDumpsys("dumpsys", listOf("dumpsys", "activity", "activities")))
        assertTrue(ShizukuShellUserService.isActivityActivitiesDumpsys("dumpsys", listOf("/system/bin/dumpsys", "activity", "activities")))
        assertTrue(ShizukuShellUserService.isActivityActivitiesDumpsys("dumpsys", listOf("dumpsys", "-T", "5000", "activity", "activities")))
        assertFalse(ShizukuShellUserService.isActivityActivitiesDumpsys("dumpsys", listOf("dumpsys", "activity", "services")))
        assertFalse(ShizukuShellUserService.isActivityActivitiesDumpsys("dumpsys", listOf("dumpsys", "window")))
        assertFalse(ShizukuShellUserService.isActivityActivitiesDumpsys("uname", listOf("uname", "-a")))

        // 2. Raw stream exceeding MAX_STREAM_BYTES sets stdoutTruncated = true and drains full pipe.
        val pipeIn = PipedInputStream(4096)
        val pipeOut = PipedOutputStream(pipeIn)
        val writerDone = CountDownLatch(1)
        val writerThread = Thread {
            val chunk = ByteArray(8192) { 'A'.code.toByte() }
            pipeOut.use { out ->
                repeat(40) { out.write(chunk) } // 320 KiB > 256 KiB
            }
            writerDone.countDown()
        }.apply { start() }

        val rawDrained = ShizukuShellUserService.drainStreamBounded(
            stream = pipeIn,
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = null,
        )
        assertTrue("Writer thread must finish without blocking on full pipe", writerDone.await(5, TimeUnit.SECONDS))
        writerThread.join(1000)
        assertTrue(rawDrained.truncated)
        assertEquals(ShizukuShellUserService.MAX_STREAM_BYTES, rawDrained.bytes.size)

        val rawParsed = manager.parseExecJson(ShizukuShellUserService.encodeExecResult(0, rawDrained))
        assertTrue(rawParsed.stdoutTruncated)

        // 3. Filtered stream where matching lines themselves exceed MAX_STREAM_BYTES sets stdoutTruncated = true.
        val hugeMatchingDump = buildString(300 * 1024) {
            appendLine("Display #0 (type BUILT_IN):")
            for (i in 1..4000) {
                appendLine("  ResumedActivity: ActivityRecord{a$i u0 com.example.app$i/.Activity$i t$i padding_xxxxxxxxxx}")
            }
        }
        val filteredDrained = ShizukuShellUserService.drainStreamBounded(
            stream = ByteArrayInputStream(hugeMatchingDump.toByteArray(Charsets.UTF_8)),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = ShizukuDisplayInspector::isActivityDumpRelevantLine,
        )
        assertTrue(filteredDrained.truncated)
        assertTrue(manager.parseExecJson(ShizukuShellUserService.encodeExecResult(0, filteredDrained)).stdoutTruncated)

        // 4. Payload <= MAX_STREAM_BYTES but > MAX_TEXT_CHARS (96,000) sets stdoutTruncated = true.
        val overCharCap = "x".repeat(ShizukuShellUserService.MAX_TEXT_CHARS + 500).toByteArray(Charsets.UTF_8)
        assertTrue(overCharCap.size < ShizukuShellUserService.MAX_STREAM_BYTES)
        val overCharCapDrained = ShizukuShellUserService.drainStreamBounded(
            stream = ByteArrayInputStream(overCharCap),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = null,
        )
        assertFalse(overCharCapDrained.truncated)
        val charCapJson = ShizukuShellUserService.encodeExecResult(exitCode = 0, stdout = overCharCapDrained)
        val charCapParsed = manager.parseExecJson(charCapJson)
        assertTrue(charCapParsed.stdoutTruncated)
        assertEquals(ShizukuShellUserService.MAX_TEXT_CHARS, charCapParsed.stdout.length)

        // 5. Legacy JSON omitting stdoutTruncated defaults to false.
        val legacyParsed = manager.parseExecJson("""{"exitCode":0,"stdout":"ok","stderr":"","timedOut":false}""")
        assertFalse(legacyParsed.stdoutTruncated)
    }

    @Test
    fun display0_failsClosedOnDumpsysFailureTruncationOrEmptyWithoutStaleActivityFallback() = runTest {
        val controller = armedController()
        var dumpsysResult = ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = validDisplay0Dump)
        var screenshotCalls = 0
        val inputCalls = ArrayList<List<String>>()

        val executor = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                controller = controller,
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeTaobaoXml) },
                screenshotProvider = {
                    screenshotCalls += 1
                    byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x09, 0x08)
                },
                onExec = { argv ->
                    if (argv.firstOrNull() == "dumpsys") {
                        dumpsysResult
                    } else {
                        inputCalls.add(argv)
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                    }
                },
            ),
            controller = controller,
            settleDelayMs = 0L,
        )

        val unverifiedCases = listOf(
            "dumpsys_failed" to ShizukuBinderManager.ShizukuExecResult(exitCode = 1, stderr = "dumpsys error"),
            "dumpsys_truncated" to ShizukuBinderManager.ShizukuExecResult(
                exitCode = 0,
                stdout = validDisplay0Dump,
                stdoutTruncated = true,
            ),
            "dumpsys_empty" to ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = ""),
            "no_visible_components" to ShizukuBinderManager.ShizukuExecResult(
                exitCode = 0,
                stdout = "Display #0 (type BUILT_IN):\n  (no resumed activity lines)\n",
            ),
        )

        for ((label, badDumpsys) in unverifiedCases) {
            // Establish a verified observation (populates cachedScreen & activeActivity).
            dumpsysResult = ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = validDisplay0Dump)
            val okObs = executor.observeScreen(includeScreenshot = false, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
            assertEquals("Control observation failed for $label", true, okObs["ok"]?.jsonPrimitive?.booleanOrNull)

            // Transition to unverified dumpsys result: must fail closed and clear cachedScreen.
            dumpsysResult = badDumpsys
            val obsFail = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
            assertEquals("observeScreen must fail closed for $label", false, obsFail["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", obsFail["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, obsFail["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertNull(obsFail["screenshotBase64"])
            assertEquals("Screenshot must be skipped for $label", 0, screenshotCalls)

            // Actuation must also fail closed without dispatching input.
            val actFail = executor.executeActions(listOf("tap 200 240"), includeScreenshot = true)
            assertEquals("executeActions must fail closed for $label", false, actFail["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", actFail["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, actFail["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertTrue("No input may execute for $label", inputCalls.isEmpty())
            assertEquals("Screenshot must remain skipped for $label", 0, screenshotCalls)

            // Even after dumpsys recovers, tap #1 must fail with STALE_ELEMENT because cachedScreen was cleared.
            dumpsysResult = ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = validDisplay0Dump)
            val staleTap = executor.executeActions(listOf("tap #1"))
            assertEquals("STALE_ELEMENT", staleTap["code"]?.jsonPrimitive?.contentOrNull)
            assertTrue("No input may execute after cachedScreen cleared for $label", inputCalls.isEmpty())
        }
    }

    @Test
    fun display0_cashierHardFenceTakesPrecedenceWhenActivityInspectionFailsOrTruncates() = runTest {
        val controller = armedController()
        var currentXml = safeTaobaoXml
        var dumpsysResult = ShizukuBinderManager.ShizukuExecResult(exitCode = 1, stderr = "dumpsys failed")
        var screenshotCalls = 0
        val inputCalls = ArrayList<List<String>>()

        val executor = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                controller = controller,
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = currentXml) },
                screenshotProvider = {
                    screenshotCalls += 1
                    byteArrayOf(1, 2, 3)
                },
                onExec = { argv ->
                    if (argv.firstOrNull() == "dumpsys") {
                        dumpsysResult
                    } else {
                        inputCalls.add(argv)
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                    }
                },
            ),
            controller = controller,
            settleDelayMs = 0L,
        )

        val fenceCases = listOf(
            Triple(
                "FINANCIAL_PACKAGE_BLOCKED",
                """<hierarchy><node text="首页" package="com.eg.android.AlipayGphone" class="android.widget.TextView" enabled="true" bounds="[0,0][400,200]" /></hierarchy>""",
                ShizukuBinderManager.ShizukuExecResult(exitCode = 1, stderr = "failed"),
            ),
            Triple(
                "PASSWORD_NODE_DETECTED",
                """<hierarchy><node text="输入密码" password="true" package="com.taobao.taobao" class="android.widget.EditText" enabled="true" bounds="[0,0][400,200]" /></hierarchy>""",
                ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = validDisplay0Dump, stdoutTruncated = true),
            ),
            Triple(
                "PAYMENT_EXECUTION_TEXT_DETECTED",
                """<hierarchy><node text="立即支付" package="com.taobao.taobao" class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][400,200]" /></hierarchy>""",
                ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = ""),
            ),
        )

        for ((expectedReason, xml, badDump) in fenceCases) {
            currentXml = xml
            dumpsysResult = badDump

            val obs = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
            assertEquals(false, obs["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CASHIER_HARD_FENCE_BLOCKED", obs["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, obs["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(expectedReason, obs["reasonCode"]?.jsonPrimitive?.contentOrNull)
            assertNull(obs["screenshotBase64"])

            val act = executor.executeActions(listOf("tap 200 240"), includeScreenshot = true)
            assertEquals(false, act["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CASHIER_HARD_FENCE_BLOCKED", act["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, act["recoverable"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(expectedReason, act["reasonCode"]?.jsonPrimitive?.contentOrNull)
        }

        assertEquals(0, screenshotCalls)
        assertTrue(inputCalls.isEmpty())
    }

    @Test
    fun streamReadFailureAfterValidPrefix_marksTruncatedAndDisplay0FailsClosedClearingCache() = runTest {
        val validPrefixBytes = (validDisplay0Dump + "\n").toByteArray(Charsets.UTF_8)
        assertTrue(validPrefixBytes.size < ShizukuShellUserService.MAX_STREAM_BYTES)

        fun failingAfterPrefixStream(): InputStream = object : InputStream() {
            private var offset = 0
            override fun read(): Int {
                if (offset < validPrefixBytes.size) return validPrefixBytes[offset++].toInt() and 0xFF
                throw IOException("simulated stream read error after valid prefix")
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (offset < validPrefixBytes.size) {
                    val count = minOf(len, validPrefixBytes.size - offset)
                    System.arraycopy(validPrefixBytes, offset, b, off, count)
                    offset += count
                    return count
                }
                throw IOException("simulated stream read error after valid prefix")
            }
        }

        // Both unfiltered and line-filtered drains must mark truncated=true on read failure.
        val rawDrained = ShizukuShellUserService.drainStreamBounded(
            stream = failingAfterPrefixStream(),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = null,
        )
        assertTrue("Unfiltered stream read failure must mark truncated=true", rawDrained.truncated)

        val filteredDrained = ShizukuShellUserService.drainStreamBounded(
            stream = failingAfterPrefixStream(),
            maxBytes = ShizukuShellUserService.MAX_STREAM_BYTES,
            lineFilter = ShizukuDisplayInspector::isActivityDumpRelevantLine,
        )
        assertTrue("Filtered stream read failure must mark truncated=true", filteredDrained.truncated)
        assertTrue("Valid prefix bytes should still be retained before failure", filteredDrained.bytes.isNotEmpty())

        val rawJson = ShizukuShellUserService.encodeExecResult(exitCode = 0, stdout = filteredDrained)
        val parsedExec = stubBinderManager().parseExecJson(rawJson)
        assertTrue(parsedExec.ok)
        assertTrue(parsedExec.stdoutTruncated)

        val inspection = ShizukuDisplayInspector.inspectExecResultForDisplay(parsedExec, 0)
        assertFalse("Partial activity dump from failed stream must not be verified", inspection.verified)
        assertEquals("dumpsys_truncated", inspection.unverifiedReason)

        // End-to-end Display 0: reject observation/actuation and clear cachedScreen.
        val controller = armedController()
        var dumpsysResult = ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = validDisplay0Dump)
        var screenshotCalls = 0
        val inputCalls = ArrayList<List<String>>()
        val executor = ShizukuStepExecutor(
            context = null,
            backend = fakeBackend(
                controller = controller,
                xmlProvider = { ShizukuBinderManager.ShizukuXmlDumpResult(xml = safeTaobaoXml) },
                screenshotProvider = {
                    screenshotCalls += 1
                    byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x09, 0x08)
                },
                onExec = { argv ->
                    if (argv.firstOrNull() == "dumpsys") {
                        dumpsysResult
                    } else {
                        inputCalls.add(argv)
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                    }
                },
            ),
            controller = controller,
            settleDelayMs = 0L,
        )

        val okObs = executor.observeScreen(includeScreenshot = false, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(true, okObs["ok"]?.jsonPrimitive?.booleanOrNull)

        dumpsysResult = parsedExec
        val failObs = executor.observeScreen(includeScreenshot = true, displayMode = ShizukuStepExecutor.MODE_MAIN_SCREEN)
        assertEquals(false, failObs["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", failObs["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, failObs["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertNull(failObs["screenshotBase64"])
        assertEquals(0, screenshotCalls)

        val failAct = executor.executeActions(listOf("tap 200 240"), includeScreenshot = true)
        assertEquals(false, failAct["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("UNVERIFIED_MAIN_DISPLAY_SURFACE", failAct["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, failAct["recoverable"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(inputCalls.isEmpty())
        assertEquals(0, screenshotCalls)

        dumpsysResult = ShizukuBinderManager.ShizukuExecResult(exitCode = 0, stdout = validDisplay0Dump)
        val staleTap = executor.executeActions(listOf("tap #1"))
        assertEquals("STALE_ELEMENT", staleTap["code"]?.jsonPrimitive?.contentOrNull)
        assertTrue(inputCalls.isEmpty())
    }
}
