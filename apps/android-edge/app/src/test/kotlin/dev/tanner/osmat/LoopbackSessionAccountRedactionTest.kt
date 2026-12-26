package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY
import dev.tanner.osmat.security.PcSessionContextSupport.PC_SESSION_ORIGIN_KEY
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * Verifies cross-account redaction for Android loopback session views, mutations, and Markdown
 * export (`/v1/sessions`, `/v1/sessions/:id`, `PATCH`, `truncate`, `branch`, `export`) across
 * Account A, Account B, signed-out, and restored Account A states without mutating stored rows.
 *
 * Author: Tanner
 */
class LoopbackSessionAccountRedactionTest {

    private val json = Json { ignoreUnknownKeys = true }

    private val hubOrigin = "https://hub.example.com"
    private val tokenA = "tok-account-alpha-secret"
    private val tokenB = "tok-account-beta-secret"

    private val acctA = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = hubOrigin, token = tokenA),
    )
    private val acctB = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = hubOrigin, token = tokenB),
    )

    private val secretReplyA = "ACCT_A_REPLY_PAYLOAD_9182"
    private val secretHostA = "workstation-alpha.example.internal"
    private val secretWorkspaceA = "/workspace/project-alpha"
    private val secretRunnerA = "runner-alpha-01"
    private val secretCursorA = "cursor-alpha-7741"
    private val secretBlankNameReplyA = "ACCT_A_BLANK_NAME_REPLY_4411"

    private val visibleReplyB = "ACCT_B_VISIBLE_REPLY_6023"
    private val visibleRunnerB = "runner-beta-02"
    private val localFileContent = "LOCAL_README_EXCERPT_SAFE"

    private val accountASecrets = listOf(
        secretReplyA,
        secretHostA,
        secretWorkspaceA,
        secretRunnerA,
        secretCursorA,
        secretBlankNameReplyA,
    )

    private fun buildFixtureSession(sessionId: String, now: Long): SecureConfigStore.StoredSessionRecord {
        val pcListA = PcSessionContextSupport.tagPcControlOutputForAccount(
            buildJsonObject {
                put("ok", true)
                put(
                    "devices",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("runnerId", secretRunnerA)
                                put("hostname", secretHostA)
                                put("workspace", secretWorkspaceA)
                            },
                        )
                    },
                )
            }.toString(),
            acctA,
        )
        val pcControlA = PcSessionContextSupport.tagPcControlOutputForAccount(
            buildJsonObject {
                put("ok", true)
                put("runnerId", secretRunnerA)
                put("hubSessionId", "hub-sess-alpha")
                put("cursor", 42)
                put("cursorToken", secretCursorA)
                put("workspace", secretWorkspaceA)
                put("reply", secretReplyA)
            }.toString(),
            acctA,
        )
        val pcControlBlankNameA = PcSessionContextSupport.tagPcControlOutputForAccount(
            buildJsonObject {
                put("ok", true)
                put("runnerId", secretRunnerA)
                put("hubSessionId", "hub-sess-alpha")
                put("cursor", 43)
                put("reply", secretBlankNameReplyA)
            }.toString(),
            acctA,
        )
        val mixedCheckpoint = buildJsonArray {
            add(
                buildJsonObject {
                    put("role", "tool")
                    put("toolName", "pc_control")
                    put("runnerId", secretRunnerA)
                    put("workspace", secretWorkspaceA)
                    put("content", secretReplyA)
                    put(PC_SESSION_ORIGIN_KEY, acctA.origin)
                    put(PC_SESSION_AUTH_FP_KEY, acctA.authFingerprint)
                },
            )
            add(
                buildJsonObject {
                    put("role", "tool")
                    put("toolName", "pc_control")
                    put("runnerId", visibleRunnerB)
                    put("content", visibleReplyB)
                    put(PC_SESSION_ORIGIN_KEY, acctB.origin)
                    put(PC_SESSION_AUTH_FP_KEY, acctB.authFingerprint)
                },
            )
            add(
                buildJsonObject {
                    put("role", "tool")
                    put("toolName", "read_file")
                    put("content", localFileContent)
                },
            )
        }.toString()
        val pureAccountACheckpoint = buildJsonArray {
            add(
                buildJsonObject {
                    put("role", "tool")
                    put("toolName", "pc_control")
                    put("runnerId", secretRunnerA)
                    put("content", secretReplyA)
                    put(PC_SESSION_ORIGIN_KEY, acctA.origin)
                    put(PC_SESSION_AUTH_FP_KEY, acctA.authFingerprint)
                },
            )
        }.toString()
        val localTool = buildJsonObject {
            put("ok", true)
            put("content", localFileContent)
        }.toString()

        return SecureConfigStore.StoredSessionRecord(
            id = sessionId,
            title = "Cross-Account Isolation Session",
            createdAt = now - 60_000,
            updatedAt = now - 1_000,
            messages = listOf(
                SecureConfigStore.StoredSessionMessage(
                    role = "user",
                    content = "Inspect remote PC devices and local notes.",
                    timestampMs = now - 50_000,
                    entryId = "u1",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "assistant",
                    content = "Checking devices and running remote task.",
                    timestampMs = now - 45_000,
                    entryId = "a1",
                    toolCalls = listOf(
                        SecureConfigStore.StoredToolCall("call_list_a", "pc_list_devices", "{}"),
                        SecureConfigStore.StoredToolCall("call_ctrl_a", "pc_control", """{"action":"send"}"""),
                        SecureConfigStore.StoredToolCall("call_blank_a", "pc_control", """{"action":"read"}"""),
                        SecureConfigStore.StoredToolCall("call_ckpt_mix", "context_checkpoint", """{"action":"recall"}"""),
                        SecureConfigStore.StoredToolCall("call_ckpt_a", "context_checkpoint", """{"action":"recall"}"""),
                        SecureConfigStore.StoredToolCall("call_local", "read_file", """{"path":"notes.md"}"""),
                    ),
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = pcListA,
                    timestampMs = now - 44_000,
                    entryId = "tr_list_a",
                    toolCallId = "call_list_a",
                    toolName = "pc_list_devices",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = pcControlA,
                    timestampMs = now - 43_000,
                    entryId = "tr_ctrl_a",
                    toolCallId = "call_ctrl_a",
                    toolName = "pc_control",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = pcControlBlankNameA,
                    timestampMs = now - 42_000,
                    entryId = "tr_blank_a",
                    toolCallId = "call_blank_a",
                    toolName = "",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = mixedCheckpoint,
                    timestampMs = now - 41_000,
                    entryId = "tr_ckpt_mix",
                    toolCallId = "call_ckpt_mix",
                    toolName = "context_checkpoint",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = pureAccountACheckpoint,
                    timestampMs = now - 40_000,
                    entryId = "tr_ckpt_a",
                    toolCallId = "call_ckpt_a",
                    toolName = "context_checkpoint",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    content = localTool,
                    timestampMs = now - 39_000,
                    entryId = "tr_local",
                    toolCallId = "call_local",
                    toolName = "read_file",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "assistant",
                    content = "Done checking local and remote status.",
                    timestampMs = now - 30_000,
                    entryId = "a2",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "user",
                    content = "Follow-up turn for truncate verification.",
                    timestampMs = now - 20_000,
                    entryId = "u2",
                ),
                SecureConfigStore.StoredSessionMessage(
                    role = "assistant",
                    content = "Follow-up reply.",
                    timestampMs = now - 10_000,
                    entryId = "a3",
                ),
            ),
        )
    }

    private fun extractEntryChain(sessionObj: JsonObject): List<Pair<String, String?>> =
        sessionObj["entries"]!!.jsonArray.map { elem ->
            val obj = elem.jsonObject
            obj["id"]!!.jsonPrimitive.content to obj["parentId"]?.jsonPrimitive?.contentOrNull
        }

    private fun findToolResult(sessionObj: JsonObject, toolCallId: String): JsonObject =
        sessionObj["entries"]!!.jsonArray
            .map { it.jsonObject }
            .first {
                it["kind"]?.jsonPrimitive?.contentOrNull == "tool_result" &&
                    it["toolCallId"]?.jsonPrimitive?.contentOrNull == toolCallId
            }

    private fun assertRedactedEntry(entry: JsonObject, expectedTool: String) {
        assertEquals(true, entry["isError"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("failed", entry["toolStatus"]?.jsonPrimitive?.contentOrNull)
        val parsed = json.parseToJsonElement(entry["content"]!!.jsonPrimitive.content).jsonObject
        assertEquals(false, parsed["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, parsed["redacted"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CROSS_ACCOUNT_REDACTED", parsed["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(expectedTool, parsed["tool"]?.jsonPrimitive?.contentOrNull)
    }

    private fun assertNoAccountASecrets(payload: String, context: String) {
        for (secret in accountASecrets) {
            assertFalse("$context must not leak $secret", payload.contains(secret))
        }
    }

    private fun assertAccountAVisible(sessionObj: JsonObject, context: String) {
        val listEntry = findToolResult(sessionObj, "call_list_a")
        assertEquals(false, listEntry["isError"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("completed", listEntry["toolStatus"]?.jsonPrimitive?.contentOrNull)
        assertTrue("$context should expose Account A host", listEntry["content"]!!.jsonPrimitive.content.contains(secretHostA))
        assertTrue("$context should expose Account A workspace", listEntry["content"]!!.jsonPrimitive.content.contains(secretWorkspaceA))

        val ctrlEntry = findToolResult(sessionObj, "call_ctrl_a")
        assertEquals(false, ctrlEntry["isError"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("completed", ctrlEntry["toolStatus"]?.jsonPrimitive?.contentOrNull)
        assertTrue("$context should expose Account A reply", ctrlEntry["content"]!!.jsonPrimitive.content.contains(secretReplyA))
        assertTrue("$context should expose Account A cursor", ctrlEntry["content"]!!.jsonPrimitive.content.contains(secretCursorA))

        val blankEntry = findToolResult(sessionObj, "call_blank_a")
        assertEquals(false, blankEntry["isError"]?.jsonPrimitive?.booleanOrNull)
        assertTrue("$context should expose Account A blank-name reply", blankEntry["content"]!!.jsonPrimitive.content.contains(secretBlankNameReplyA))

        val mixedEntry = findToolResult(sessionObj, "call_ckpt_mix")
        val mixedText = mixedEntry["content"]!!.jsonPrimitive.content
        assertTrue("$context mixed checkpoint keeps Account A item", mixedText.contains(secretReplyA))
        assertTrue("$context mixed checkpoint keeps local item", mixedText.contains(localFileContent))
        assertFalse("$context mixed checkpoint hides Account B item", mixedText.contains(visibleReplyB))

        val localEntry = findToolResult(sessionObj, "call_local")
        assertTrue("$context keeps local tool result", localEntry["content"]!!.jsonPrimitive.content.contains(localFileContent))
    }

    private fun assertAccountBRedacted(sessionObj: JsonObject, rawBody: String, context: String) {
        assertNoAccountASecrets(rawBody, context)
        assertRedactedEntry(findToolResult(sessionObj, "call_list_a"), "pc_list_devices")
        assertRedactedEntry(findToolResult(sessionObj, "call_ctrl_a"), "pc_control")
        assertRedactedEntry(findToolResult(sessionObj, "call_blank_a"), "pc_control")
        assertRedactedEntry(findToolResult(sessionObj, "call_ckpt_a"), "context_checkpoint")

        val mixedEntry = findToolResult(sessionObj, "call_ckpt_mix")
        assertEquals(false, mixedEntry["isError"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("completed", mixedEntry["toolStatus"]?.jsonPrimitive?.contentOrNull)
        val mixedText = mixedEntry["content"]!!.jsonPrimitive.content
        assertTrue("$context mixed checkpoint keeps Account B item", mixedText.contains(visibleReplyB))
        assertTrue("$context mixed checkpoint keeps local item", mixedText.contains(localFileContent))

        val localEntry = findToolResult(sessionObj, "call_local")
        assertEquals(false, localEntry["isError"]?.jsonPrimitive?.booleanOrNull)
        assertTrue("$context keeps local tool result", localEntry["content"]!!.jsonPrimitive.content.contains(localFileContent))
    }

    private fun assertSignedOutRedacted(sessionObj: JsonObject, rawBody: String, context: String) {
        assertNoAccountASecrets(rawBody, context)
        assertFalse("$context must not leak Account B reply when signed out", rawBody.contains(visibleReplyB))
        assertFalse("$context must not leak Account B runner when signed out", rawBody.contains(visibleRunnerB))
        assertRedactedEntry(findToolResult(sessionObj, "call_list_a"), "pc_list_devices")
        assertRedactedEntry(findToolResult(sessionObj, "call_ctrl_a"), "pc_control")
        assertRedactedEntry(findToolResult(sessionObj, "call_blank_a"), "pc_control")
        assertRedactedEntry(findToolResult(sessionObj, "call_ckpt_a"), "context_checkpoint")

        val mixedEntry = findToolResult(sessionObj, "call_ckpt_mix")
        val mixedText = mixedEntry["content"]!!.jsonPrimitive.content
        assertTrue("$context mixed checkpoint keeps local item when signed out", mixedText.contains(localFileContent))

        val localEntry = findToolResult(sessionObj, "call_local")
        assertTrue("$context keeps local tool result when signed out", localEntry["content"]!!.jsonPrimitive.content.contains(localFileContent))
    }

    @Test
    fun allSixLoopbackSessionEndpointsEnforceAccountRedactionAndPreserveStoredRows() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-redact-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val now = System.currentTimeMillis()
            val sessionId = "sess-acct-iso"
            val initialRecord = buildFixtureSession(sessionId, now)
            store.upsertSession(initialRecord)
            store.saveAgentHubConfig(baseUrl = hubOrigin, token = tokenA)

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "redact-secret",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "redact-secret")

                // 1. Account A active: all Account A outputs visible; capture baseline entryId/parentId chain
                val (listCodeA, listBodyA) = rawRequest(port, "GET", "/v1/sessions", headers)
                assertEquals(200, listCodeA)
                val listSessionA = json.parseToJsonElement(listBodyA).jsonObject["sessions"]!!.jsonArray.single().jsonObject
                val baselineChain = extractEntryChain(listSessionA)
                assertAccountAVisible(listSessionA, "Account A GET /v1/sessions")

                val (getCodeA, getBodyA) = rawRequest(port, "GET", "/v1/sessions/$sessionId", headers)
                assertEquals(200, getCodeA)
                val getSessionA = json.parseToJsonElement(getBodyA).jsonObject["session"]!!.jsonObject
                assertEquals(baselineChain, extractEntryChain(getSessionA))
                assertAccountAVisible(getSessionA, "Account A GET /v1/sessions/:id")

                val (expCodeA, expBodyA) = rawRequest(port, "GET", "/v1/sessions/$sessionId/export", headers)
                assertEquals(200, expCodeA)
                val expMdA = json.parseToJsonElement(expBodyA).jsonObject["markdown"]!!.jsonPrimitive.content
                assertTrue(expMdA.contains(secretReplyA))
                assertTrue(expMdA.contains(secretHostA))
                assertTrue(expMdA.contains(localFileContent))
                assertFalse(expMdA.contains(visibleReplyB))

                // 2. Switch to Account B: all 6 endpoints redact Account A without changing entryId/parentId
                store.saveAgentHubConfig(baseUrl = hubOrigin, token = tokenB)

                val (listCodeB, listBodyB) = rawRequest(port, "GET", "/v1/sessions", headers)
                assertEquals(200, listCodeB)
                val listSessionB = json.parseToJsonElement(listBodyB).jsonObject["sessions"]!!.jsonArray.single().jsonObject
                assertEquals(baselineChain, extractEntryChain(listSessionB))
                assertAccountBRedacted(listSessionB, listBodyB, "Account B GET /v1/sessions")

                val (getCodeB, getBodyB) = rawRequest(port, "GET", "/v1/sessions/$sessionId", headers)
                assertEquals(200, getCodeB)
                val getSessionB = json.parseToJsonElement(getBodyB).jsonObject["session"]!!.jsonObject
                assertEquals(baselineChain, extractEntryChain(getSessionB))
                assertAccountBRedacted(getSessionB, getBodyB, "Account B GET /v1/sessions/:id")

                val (patchCodeB, patchBodyB) = rawRequest(
                    port,
                    "PATCH",
                    "/v1/sessions/$sessionId",
                    headers,
                    """{"title":"Renamed Under Account B"}""",
                )
                assertEquals(200, patchCodeB)
                val patchSessionB = json.parseToJsonElement(patchBodyB).jsonObject["session"]!!.jsonObject
                assertEquals(baselineChain, extractEntryChain(patchSessionB))
                assertAccountBRedacted(patchSessionB, patchBodyB, "Account B PATCH /v1/sessions/:id")

                val (branchCodeB, branchBodyB) = rawRequest(
                    port,
                    "POST",
                    "/v1/sessions/$sessionId/branch",
                    headers,
                    """{"entryId":"a2","newSessionId":"sess-branch-b","newTitle":"Branch Under B"}""",
                )
                assertEquals(200, branchCodeB)
                val branchSessionB = json.parseToJsonElement(branchBodyB).jsonObject["session"]!!.jsonObject
                assertAccountBRedacted(branchSessionB, branchBodyB, "Account B POST /v1/sessions/:id/branch")

                val (truncCodeB, truncBodyB) = rawRequest(
                    port,
                    "POST",
                    "/v1/sessions/$sessionId/truncate",
                    headers,
                    """{"beforeEntryId":"u2"}""",
                )
                assertEquals(200, truncCodeB)
                val truncSessionB = json.parseToJsonElement(truncBodyB).jsonObject["session"]!!.jsonObject
                assertAccountBRedacted(truncSessionB, truncBodyB, "Account B POST /v1/sessions/:id/truncate")

                val (expCodeB, expBodyB) = rawRequest(port, "GET", "/v1/sessions/$sessionId/export", headers)
                assertEquals(200, expCodeB)
                val expMdB = json.parseToJsonElement(expBodyB).jsonObject["markdown"]!!.jsonPrimitive.content
                assertNoAccountASecrets(expMdB, "Account B GET /v1/sessions/:id/export")
                assertTrue(expMdB.contains("CROSS_ACCOUNT_REDACTED"))
                assertTrue(expMdB.contains("[failed]"))
                assertTrue(expMdB.contains(visibleReplyB))
                assertTrue(expMdB.contains(localFileContent))

                // 3. Sign out: all remote PC outputs redacted across endpoints; local turns preserved
                store.saveAgentHubConfig(clearAuth = true)

                val (getCodeOut, getBodyOut) = rawRequest(port, "GET", "/v1/sessions/$sessionId", headers)
                assertEquals(200, getCodeOut)
                val getSessionOut = json.parseToJsonElement(getBodyOut).jsonObject["session"]!!.jsonObject
                assertSignedOutRedacted(getSessionOut, getBodyOut, "Signed-out GET /v1/sessions/:id")

                val (listCodeOut, listBodyOut) = rawRequest(port, "GET", "/v1/sessions", headers)
                assertEquals(200, listCodeOut)
                assertNoAccountASecrets(listBodyOut, "Signed-out GET /v1/sessions")
                assertFalse(listBodyOut.contains(visibleReplyB))

                val (expCodeOut, expBodyOut) = rawRequest(port, "GET", "/v1/sessions/$sessionId/export", headers)
                assertEquals(200, expCodeOut)
                val expMdOut = json.parseToJsonElement(expBodyOut).jsonObject["markdown"]!!.jsonPrimitive.content
                assertNoAccountASecrets(expMdOut, "Signed-out GET /v1/sessions/:id/export")
                assertFalse(expMdOut.contains(visibleReplyB))
                assertTrue(expMdOut.contains("CROSS_ACCOUNT_REDACTED"))
                assertTrue(expMdOut.contains(localFileContent))

                // 4. Switch back to Account A: original Account A outputs restored intact from disk
                store.saveAgentHubConfig(baseUrl = hubOrigin, token = tokenA)

                val (getCodeRestored, getBodyRestored) = rawRequest(port, "GET", "/v1/sessions/$sessionId", headers)
                assertEquals(200, getCodeRestored)
                val getSessionRestored = json.parseToJsonElement(getBodyRestored).jsonObject["session"]!!.jsonObject
                assertAccountAVisible(getSessionRestored, "Restored Account A GET /v1/sessions/:id")

                val (branchGetCode, branchGetBody) = rawRequest(port, "GET", "/v1/sessions/sess-branch-b", headers)
                assertEquals(200, branchGetCode)
                val branchSessionRestored = json.parseToJsonElement(branchGetBody).jsonObject["session"]!!.jsonObject
                assertAccountAVisible(branchSessionRestored, "Restored Account A branched session")

                val (expCodeRestored, expBodyRestored) = rawRequest(port, "GET", "/v1/sessions/$sessionId/export", headers)
                assertEquals(200, expCodeRestored)
                val expMdRestored = json.parseToJsonElement(expBodyRestored).jsonObject["markdown"]!!.jsonPrimitive.content
                assertTrue(expMdRestored.contains(secretReplyA))
                assertTrue(expMdRestored.contains(secretHostA))
                assertTrue(expMdRestored.contains(secretCursorA))
                assertFalse(expMdRestored.contains("CROSS_ACCOUNT_REDACTED"))

                // Verify persisted rows on disk still hold the original Account A payload verbatim
                val persisted = store.getSession(sessionId)!!
                assertTrue(persisted.messages.any { it.toolCallId == "call_ctrl_a" && it.content.contains(secretReplyA) })
                assertTrue(persisted.messages.any { it.toolCallId == "call_list_a" && it.content.contains(secretHostA) })
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun sanitizeStoredToolResultForAccountHandlesNullScopeNonToolRolesAndCheckpoints() {
        val pcMsg = SecureConfigStore.StoredSessionMessage(
            role = "tool",
            content = PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"reply":"$secretReplyA"}""", acctA),
            toolCallId = "c1",
            toolName = "pc_control",
        )
        val userMsg = SecureConfigStore.StoredSessionMessage(role = "user", content = secretReplyA)

        val noScope = PcSessionContextSupport.sanitizeStoredToolResultForAccount(pcMsg, activeAccount = null)
        assertFalse(noScope.redacted)
        assertFalse(noScope.isError)
        assertEquals(pcMsg.content, noScope.content)

        val userRes = PcSessionContextSupport.sanitizeStoredToolResultForAccount(userMsg, activeAccount = acctB)
        assertFalse(userRes.redacted)
        assertEquals(secretReplyA, userRes.content)

        val foreignRes = PcSessionContextSupport.sanitizeStoredToolResultForAccount(pcMsg, activeAccount = acctB)
        assertTrue(foreignRes.redacted)
        assertTrue(foreignRes.fullyRedacted)
        assertTrue(foreignRes.isError)
        assertTrue(foreignRes.content.contains("CROSS_ACCOUNT_REDACTED"))
        assertFalse(foreignRes.content.contains(secretReplyA))
    }

    private fun rawRequest(
        port: Int,
        method: String,
        path: String,
        headers: Map<String, String>,
        body: String? = null,
    ): Pair<Int, String> {
        Socket().use { sock ->
            sock.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 3_000)
            sock.soTimeout = 3_000
            val bodyBytes = body?.toByteArray(StandardCharsets.UTF_8)
            val req = buildString {
                append(method).append(' ').append(path).append(" HTTP/1.1\r\n")
                append("Host: 127.0.0.1:").append(port).append("\r\n")
                append("Connection: close\r\n")
                if (bodyBytes != null) {
                    append("Content-Type: application/json; charset=utf-8\r\n")
                    append("Content-Length: ").append(bodyBytes.size).append("\r\n")
                }
                headers.forEach { (k, v) -> append(k).append(": ").append(v).append("\r\n") }
                append("\r\n")
            }
            val out = sock.getOutputStream()
            out.write(req.toByteArray(StandardCharsets.UTF_8))
            if (bodyBytes != null) out.write(bodyBytes)
            out.flush()
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: error("Empty HTTP response")
            val statusCode = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: error("Bad status: $statusLine")
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            return statusCode to reader.readText()
        }
    }
}
