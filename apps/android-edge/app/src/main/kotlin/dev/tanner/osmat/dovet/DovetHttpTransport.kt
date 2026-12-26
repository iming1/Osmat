package dev.tanner.osmat.dovet

import dev.tanner.osmat.agenthub.AgentHubHttpCancelSupport
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
import dev.tanner.osmat.keepalive.intOrNull
import dev.tanner.osmat.keepalive.objOrNull
import dev.tanner.osmat.keepalive.parseObjectOrNull
import dev.tanner.osmat.keepalive.strOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure-JDK HTTP transport & header builder for Android Edge Dovet Relay v2.1 client.
 * Enforces `instanceFollowRedirects = false`, HTTPS on public hosts, and 64 KB bounded streaming
 * so file downloads never buffer up to 256 MB into the foreground service heap.
 * Author: Tanner
 */
internal object DovetHttpTransport {
    private const val MAX_JSON_RESP_BYTES = 4 * 1024 * 1024
    internal const val DOVET_ABORTED_CODE = "DOVET_ABORTED"
    private const val DOVET_ABORTED_MESSAGE = "Dovet 请求已取消。"
    private val RETRYABLE_GET_STATUS = setOf(502, 503, 504)
    private val UPLOAD_UUID_RE = Regex("^[A-Za-z0-9._-]{1,64}$")

    private class DovetAbortedException : RuntimeException()

    internal fun abortedErrorBody(): String = errorBody(DOVET_ABORTED_CODE, DOVET_ABORTED_MESSAGE)

    private fun abortedBinaryResp(): BinaryHttpResp = BinaryHttpResp(false, 499, ByteArray(0), DOVET_ABORTED_CODE)

    private fun abortedStreamResp(bytesWritten: Long = 0L): StreamDownloadResp =
        StreamDownloadResp(false, 499, bytesWritten = bytesWritten, errorMessage = DOVET_ABORTED_CODE)

    internal fun isValidUploadUuid(uuid: String): Boolean =
        uuid != "." && uuid != ".." && UPLOAD_UUID_RE.matches(uuid)

    data class RawHttpResp(
        val ok: Boolean,
        val status: Int,
        val bodyText: String,
        val errorMessage: String? = null,
    )

    data class BinaryHttpResp(
        val ok: Boolean,
        val status: Int,
        val bytes: ByteArray,
        val errorMessage: String? = null,
        val contentType: String? = null,
    )

    data class StreamDownloadResp(
        val ok: Boolean,
        val status: Int,
        val bytesWritten: Long = 0L,
        val contentType: String? = null,
        val errorMessage: String? = null,
        val previewBytes: ByteArray = ByteArray(0),
    )

    private fun validateFullRequestUrl(urlStr: String): URI {
        val qIdx = urlStr.indexOf('?')
        val baseAndPath = if (qIdx >= 0) urlStr.substring(0, qIdx) else urlStr
        DovetGuards.validateServerUrl(baseAndPath)
        return URI(urlStr)
    }

    fun requestText(
        method: String,
        urlStr: String,
        headers: Map<String, String> = emptyMap(),
        bodyBytes: ByteArray? = null,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): RawHttpResp {
        val res = requestRaw(method, urlStr, headers, bodyBytes, MAX_JSON_RESP_BYTES, isCancelled, onAbortableConnection)
        return RawHttpResp(res.ok, res.status, String(res.bytes, StandardCharsets.UTF_8), res.errorMessage)
    }

    fun requestRaw(
        method: String,
        urlStr: String,
        headers: Map<String, String> = emptyMap(),
        bodyBytes: ByteArray? = null,
        maxResponseBytes: Int = MAX_JSON_RESP_BYTES,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
    ): BinaryHttpResp {
        if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return abortedBinaryResp()
        val uri = try {
            validateFullRequestUrl(urlStr)
        } catch (e: DovetGuards.DovetUrlException) {
            return BinaryHttpResp(false, 400, ByteArray(0), e.message)
        }
        val allowRetry = method.equals("GET", ignoreCase = true) && bodyBytes == null
        val maxAttempts = if (allowRetry) 2 else 1
        var lastResp: BinaryHttpResp? = null
        var lastErr: Exception? = null

        for (attempt in 0 until maxAttempts) {
            if (attempt > 0 && !AgentHubHttpCancelSupport.sleepWithCancel(200L, isCancelled)) {
                return abortedBinaryResp()
            }
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return abortedBinaryResp()
            var conn: HttpURLConnection? = null
            var shouldDisconnect = true
            val abortedByHook = AtomicBoolean(false)
            var abortHookRegistered = false
            try {
                conn = (uri.toURL().openConnection() as HttpURLConnection).apply {
                    requestMethod = method
                    connectTimeout = 8_000
                    readTimeout = 30_000
                    instanceFollowRedirects = false
                    if (attempt > 0) setRequestProperty("Connection", "close")
                    for ((k, v) in headers) setRequestProperty(k, v)
                }
                abortHookRegistered = true
                if (!AgentHubHttpCancelSupport.registerAbortableConnection(conn, isCancelled, onAbortableConnection, abortedByHook)) {
                    return abortedBinaryResp()
                }
                if (bodyBytes != null) {
                    conn.doOutput = true
                    conn.setFixedLengthStreamingMode(bodyBytes.size)
                    conn.outputStream.use { it.write(bodyBytes) }
                }
                val code = LoopbackHttpSupport.readResponseCodeSafely(conn)
                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) return abortedBinaryResp()
                if (code in 300..399) {
                    return BinaryHttpResp(false, 502, ByteArray(0), "DOVET_REDIRECT_BLOCKED")
                }
                if (conn.contentLengthLong > maxResponseBytes.toLong()) {
                    return BinaryHttpResp(false, 413, ByteArray(0), "Response exceeds $maxResponseBytes byte limit")
                }
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val bytes = stream?.use { readBoundedBytes(it, maxResponseBytes, isCancelled, abortedByHook) } ?: ByteArray(0)
                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) return abortedBinaryResp()
                val resp = BinaryHttpResp(
                    code in 200..299,
                    code,
                    bytes,
                    if (code in 200..299) null else "HTTP $code",
                    conn.contentType,
                )
                if (allowRetry && code in RETRYABLE_GET_STATUS && attempt + 1 < maxAttempts) {
                    if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) return abortedBinaryResp()
                    lastResp = resp
                    continue
                }
                if (code in 200..299 && bytes.size < maxResponseBytes) shouldDisconnect = false
                return resp
            } catch (_: DovetAbortedException) {
                return abortedBinaryResp()
            } catch (e: DovetGuards.DovetUrlException) {
                return BinaryHttpResp(false, 400, ByteArray(0), e.message)
            } catch (err: IOException) {
                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) return abortedBinaryResp()
                lastErr = err
                if (!allowRetry || attempt + 1 >= maxAttempts) break
            } catch (err: Exception) {
                if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) return abortedBinaryResp()
                lastErr = err
                break
            } finally {
                if (abortHookRegistered) AgentHubHttpCancelSupport.clearAbortableConnection(onAbortableConnection)
                if (shouldDisconnect) runCatching { conn?.disconnect() }
            }
        }
        if (lastResp != null) return lastResp
        val (_, msg) = LoopbackHttpSupport.classifyNetworkFailure(lastErr ?: IOException("Network error"), urlStr, "Dovet 服务")
        return BinaryHttpResp(false, 502, ByteArray(0), msg)
    }

    fun streamToOutput(
        urlStr: String,
        headers: Map<String, String> = emptyMap(),
        maxBytes: Long = DovetGuards.MAX_FILE_BYTES,
        previewLimitBytes: Int = 0,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        openSink: (contentType: String?, contentLength: Long) -> OutputStream,
    ): StreamDownloadResp {
        if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return abortedStreamResp()
        var conn: HttpURLConnection? = null
        var shouldDisconnect = true
        val abortedByHook = AtomicBoolean(false)
        var abortHookRegistered = false
        return try {
            val uri = validateFullRequestUrl(urlStr)
            conn = (uri.toURL().openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 8_000
                readTimeout = 60_000
                instanceFollowRedirects = false
                for ((k, v) in headers) setRequestProperty(k, v)
            }
            abortHookRegistered = true
            if (!AgentHubHttpCancelSupport.registerAbortableConnection(conn, isCancelled, onAbortableConnection, abortedByHook)) {
                return abortedStreamResp()
            }
            val code = LoopbackHttpSupport.readResponseCodeSafely(conn)
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) return abortedStreamResp()
            if (code in 300..399) {
                return StreamDownloadResp(false, 502, errorMessage = "DOVET_REDIRECT_BLOCKED")
            }
            if (code !in 200..299) {
                conn.errorStream?.use { readBoundedBytes(it, 4096, isCancelled, abortedByHook) }
                return StreamDownloadResp(false, code, errorMessage = "HTTP $code")
            }
            val declaredLen = conn.contentLengthLong
            if (declaredLen > maxBytes) {
                return StreamDownloadResp(false, 413, errorMessage = "DOVET_FILE_TOO_LARGE")
            }
            val sink = openSink(conn.contentType, declaredLen)
            val buf = ByteArray(DovetGuards.STREAM_CHUNK_BYTES)
            val preview = if (previewLimitBytes > 0) ByteArrayOutputStream(minOf(previewLimitBytes, 8192)) else null
            var total = 0L
            conn.inputStream.use { input ->
                while (true) {
                    if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                        return abortedStreamResp(total)
                    }
                    val n = input.read(buf)
                    if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                        return abortedStreamResp(total)
                    }
                    if (n < 0) break
                    if (n == 0) continue
                    total += n
                    if (total > maxBytes) {
                        return StreamDownloadResp(false, 413, bytesWritten = total, errorMessage = "DOVET_FILE_TOO_LARGE")
                    }
                    if (preview != null && preview.size() < previewLimitBytes) {
                        val take = minOf(n, previewLimitBytes - preview.size())
                        preview.write(buf, 0, take)
                    }
                    sink.write(buf, 0, n)
                }
            }
            sink.flush()
            if (declaredLen >= 0L && total < declaredLen) {
                return StreamDownloadResp(false, 502, bytesWritten = total, errorMessage = "Premature EOF ($total/$declaredLen)")
            }
            shouldDisconnect = false
            StreamDownloadResp(
                ok = true,
                status = 200,
                bytesWritten = total,
                contentType = conn.contentType,
                previewBytes = preview?.toByteArray() ?: ByteArray(0),
            )
        } catch (_: DovetAbortedException) {
            abortedStreamResp()
        } catch (e: DovetGuards.DovetUrlException) {
            StreamDownloadResp(false, 400, errorMessage = e.message)
        } catch (err: Exception) {
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) {
                return abortedStreamResp()
            }
            StreamDownloadResp(false, 502, errorMessage = err.message ?: "Network error")
        } finally {
            if (abortHookRegistered) AgentHubHttpCancelSupport.clearAbortableConnection(onAbortableConnection)
            if (shouldDisconnect) runCatching { conn?.disconnect() }
        }
    }

    private fun readBoundedBytes(
        input: InputStream,
        maxBytes: Int,
        isCancelled: (() -> Boolean)? = null,
        abortedByHook: AtomicBoolean? = null,
    ): ByteArray {
        val out = ByteArrayOutputStream(minOf(maxBytes, 8192))
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) throw DovetAbortedException()
            val n = input.read(buf)
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled, abortedByHook)) throw DovetAbortedException()
            if (n < 0) break
            if (n == 0) continue
            total += n
            if (total > maxBytes) {
                throw IllegalStateException("DOVET_RESPONSE_TOO_LARGE")
            }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    fun buildHeaders(
        authCode: String,
        senderId: String,
        senderName: String,
        contentType: String? = null,
        metaJson: String? = null,
    ): Map<String, String> {
        val map = LinkedHashMap<String, String>()
        map["X-Sender-Device"] = senderId
        if (senderName.isNotBlank()) {
            map["X-Sender-Name"] = URLEncoder.encode(senderName, StandardCharsets.UTF_8.name()).replace("+", "%20")
        }
        if (!metaJson.isNullOrBlank()) {
            map["X-Dovet-Meta"] = URLEncoder.encode(metaJson, StandardCharsets.UTF_8.name()).replace("+", "%20")
        }
        if (authCode.isNotBlank()) map["Authorization"] = "Bearer $authCode"
        if (!contentType.isNullOrBlank()) map["Content-Type"] = contentType
        return map
    }

    fun parseEnvelope(
        json: Json,
        resp: RawHttpResp,
        fallback: String,
    ): Pair<JsonObject?, Pair<Int, String>?> {
        if (!resp.ok) return null to mapUpstreamErrorPair(resp, fallback)
        val obj = json.parseObjectOrNull(resp.bodyText)
            ?: return null to (502 to errorBody("DOVET_INVALID_JSON", "$fallback (invalid JSON)"))
        val envCode = obj["code"].intOrNull()
        if (envCode != null && envCode >= 400) {
            val errEl = obj["error"]
            val errObj = errEl.objOrNull()
            val msg = obj["message"].strOrNull()?.takeIf { it.isNotBlank() }
                ?: obj["msg"].strOrNull()?.takeIf { it.isNotBlank() }
                ?: errObj?.get("message").strOrNull()?.takeIf { it.isNotBlank() }
                ?: errObj?.get("msg").strOrNull()?.takeIf { it.isNotBlank() }
                ?: errEl.strOrNull()?.takeIf { it.isNotBlank() }
                ?: "$fallback (code $envCode)"
            if (envCode == 401 || envCode == 403) return null to (envCode to errorBody("DOVET_AUTH_FAILED", msg))
            val status = if (envCode in 400..599) envCode else 502
            return null to (status to errorBody("DOVET_UPSTREAM_ERROR", msg))
        }
        return obj to null
    }

    fun mapUpstreamErrorPair(resp: RawHttpResp, fallback: String): Pair<Int, String> {
        if (resp.status == 499 || resp.errorMessage == DOVET_ABORTED_CODE) {
            return 499 to abortedErrorBody()
        }
        if (resp.status == 401 || resp.status == 403) {
            return resp.status to errorBody("DOVET_AUTH_FAILED", "Dovet 访问密码错误或未授权。")
        }
        if (resp.errorMessage == "DOVET_REDIRECT_BLOCKED") {
            return 502 to errorBody("DOVET_REDIRECT_BLOCKED", "$fallback (DOVET_REDIRECT_BLOCKED)")
        }
        val status = if (resp.status in 400..599) resp.status else 502
        return status to errorBody("DOVET_UPSTREAM_ERROR", "$fallback (${resp.errorMessage ?: "HTTP $status"})")
    }

    fun errorBody(code: String, message: String): String = buildJsonObject {
        put("ok", false)
        put("code", code)
        put("error", message)
        put("message", message)
    }.toString()

    fun probeErrorBody(
        serverUrl: String,
        latencyMs: Long,
        configSource: String,
        error: String,
        message: String,
    ): String = buildJsonObject {
        put("ok", false)
        put("serverUrl", serverUrl)
        put("baseUrl", serverUrl)
        put("latencyMs", latencyMs)
        put("configSource", configSource)
        put("error", error)
        put("message", message)
    }.toString()

    fun probeErrorFromEnvelope(
        json: Json,
        err: Pair<Int, String>,
        serverUrl: String,
        latencyMs: Long,
        configSource: String,
    ): Pair<Int, String>? {
        val (status, body) = err
        val errObj = json.parseObjectOrNull(body)
        val code = errObj?.get("code").strOrNull() ?: "DOVET_UPSTREAM_ERROR"
        if (code == "DOVET_AUTH_FAILED") return null
        val msg = errObj?.get("message").strOrNull() ?: "校验 Dovet 权限失败"
        return status to probeErrorBody(serverUrl, latencyMs, configSource, code, msg)
    }

    fun uploadChunkedStream(
        json: Json,
        baseUrl: String,
        authCode: String,
        targetRoom: String,
        senderId: String,
        senderName: String,
        metaJson: String,
        safeName: String,
        totalBytes: Long,
        extraTextMsgId: Int? = null,
        isCancelled: (() -> Boolean)? = null,
        onAbortableConnection: (((() -> Unit)?) -> Unit)? = null,
        feedChunks: ((ByteArray) -> Pair<Int, String>?) -> Pair<Int, String>?,
    ): Pair<Int, String> {
        if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return 499 to abortedErrorBody()
        val initResp = requestText(
            "POST",
            "$baseUrl/upload/chunk",
            headers = buildHeaders(authCode, senderId, senderName, "text/plain; charset=utf-8", metaJson),
            bodyBytes = safeName.toByteArray(StandardCharsets.UTF_8),
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        val (initObj, initErr) = parseEnvelope(json, initResp, "初始化 Dovet 分片上传失败")
        if (initErr != null) return initErr
        val uuid = initObj?.get("result").objOrNull()?.get("uuid").strOrNull()?.trim().orEmpty()
        if (uuid.isEmpty()) return 502 to errorBody("DOVET_UPLOAD_INIT_FAILED", "未获取到上传会话 UUID。")
        if (!isValidUploadUuid(uuid)) return 502 to errorBody("DOVET_UPLOAD_INIT_FAILED", "上传会话 UUID 格式无效。")

        val chunkFailure = feedChunks { slice ->
            if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return@feedChunks 499 to abortedErrorBody()
            val chunkResp = requestText(
                "POST",
                "$baseUrl/upload/chunk/$uuid",
                headers = buildHeaders(authCode, senderId, senderName, "application/octet-stream", metaJson),
                bodyBytes = slice,
                isCancelled = isCancelled,
                onAbortableConnection = onAbortableConnection,
            )
            parseEnvelope(json, chunkResp, "上传 Dovet 文件分片失败").second
        }
        if (chunkFailure != null) return chunkFailure
        if (AgentHubHttpCancelSupport.isRequestCancelled(isCancelled)) return 499 to abortedErrorBody()

        val finResp = requestText(
            "POST",
            DovetGuards.withRoom(baseUrl, "/upload/finish/$uuid", targetRoom),
            headers = buildHeaders(authCode, senderId, senderName, metaJson = metaJson),
            bodyBytes = ByteArray(0),
            isCancelled = isCancelled,
            onAbortableConnection = onAbortableConnection,
        )
        val (finObj, finErr) = parseEnvelope(json, finResp, "完成 Dovet 文件上传失败")
        if (finErr != null) return finErr
        val resObj = finObj?.get("result").objOrNull()
        val fileMsgId = resObj?.get("id").intOrNull()
        val fileName = resObj?.get("name").strOrNull() ?: safeName
        val cache = (resObj?.get("cache").strOrNull() ?: uuid).trim()
        val encName = URLEncoder.encode(DovetGuards.sanitizeFileName(fileName), StandardCharsets.UTF_8.name()).replace("+", "%20")
        val remoteUrl = "$baseUrl/file/${URLEncoder.encode(cache, StandardCharsets.UTF_8.name()).replace("+", "%20")}/$encName"
        val fileUrl = if (DovetGuards.CACHE_UUID_RE.matches(cache)) {
            "/v1/plugins/dovet/file/${cache.lowercase()}/$encName"
        } else {
            remoteUrl
        }
        val payload = buildJsonObject {
            put("ok", true)
            put("room", targetRoom)
            put("sender", senderId)
            put("senderName", senderName)
            extraTextMsgId?.let { put("textMessageId", it) }
            fileMsgId?.let { put("fileMessageId", it) }
            put("fileName", fileName)
            put("fileSize", totalBytes)
            put("cache", cache)
            put("fileUrl", fileUrl)
            put("url", remoteUrl)
        }.toString()
        return 200 to payload
    }

    fun enrichMessageItems(rawItems: JsonArray, targetRoom: String, baseUrl: String): JsonArray = buildJsonArray {
        for (el in rawItems) {
            val obj = el as? JsonObject ?: continue
            add(
                buildJsonObject {
                    for ((k, v) in obj) put(k, v)
                    val type = obj["type"].strOrNull()
                    val content = obj["content"].strOrNull()
                    val existingText = obj["text"].strOrNull()
                    if (type == "text") {
                        val decoded = existingText ?: content?.let(DovetGuards::decodeHtmlText).orEmpty()
                        put("text", decoded)
                        put("plainText", decoded)
                    }
                    if ("room" !in obj) put("room", targetRoom)
                    val cache = obj["cache"].strOrNull()?.trim()
                    val name = obj["name"].strOrNull()
                    if (type == "file" && !cache.isNullOrBlank()) {
                        val safeName = DovetGuards.sanitizeFileName(name ?: "$cache.bin")
                        val encName = URLEncoder.encode(safeName, StandardCharsets.UTF_8.name()).replace("+", "%20")
                        val resolvedUrl = if (DovetGuards.CACHE_UUID_RE.matches(cache)) {
                            "/v1/plugins/dovet/file/${cache.lowercase()}/$encName"
                        } else {
                            val encCache = URLEncoder.encode(cache, StandardCharsets.UTF_8.name()).replace("+", "%20")
                            "$baseUrl/file/$encCache/$encName"
                        }
                        put("fileUrl", resolvedUrl)
                    }
                },
            )
        }
    }

    fun buildProbeSuccessPayload(
        targetBase: String,
        latencyMs: Long,
        authRequired: Boolean,
        authValid: Boolean,
        protoVer: Int,
        caps: JsonArray,
        configSource: String,
        roomsCount: Int?,
    ): String = buildJsonObject {
        put("ok", authValid)
        put("serverUrl", targetBase)
        put("baseUrl", targetBase)
        put("latencyMs", latencyMs)
        put("authRequired", authRequired)
        put("authValid", authValid)
        put("protocolVersion", protoVer)
        put("capabilities", caps)
        put("configSource", configSource)
        roomsCount?.let { put("roomsCount", it) }
        if (!authValid) {
            put("error", "DOVET_AUTH_FAILED")
            put("message", "访问密码错误或未填写。")
        }
    }.toString()

    fun movePulledTempFile(tmp: File, destFile: File): Boolean {
        if (Files.isSymbolicLink(destFile.toPath())) {
            runCatching { tmp.delete() }
            return false
        }
        var symlinkEscape = false
        runCatching {
            Files.move(tmp.toPath(), destFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }.onFailure {
            if (Files.isSymbolicLink(destFile.toPath())) {
                runCatching { tmp.delete() }
                symlinkEscape = true
                return@onFailure
            }
            tmp.inputStream().use { ins -> destFile.outputStream().use { outs -> ins.copyTo(outs, DovetGuards.STREAM_CHUNK_BYTES) } }
            runCatching { tmp.delete() }
        }
        return !symlinkEscape
    }

    fun buildPullSuccessPayload(
        targetRoom: String,
        messageId: Int,
        safeName: String,
        relSaved: String,
        dl: StreamDownloadResp,
        wantPreview: Int,
    ): String {
        val textPreview = if (wantPreview > 0 && dl.previewBytes.isNotEmpty()) {
            String(dl.previewBytes, StandardCharsets.UTF_8)
        } else {
            null
        }
        return buildJsonObject {
            put("ok", true)
            put("room", targetRoom)
            put("messageId", messageId)
            put("fileName", safeName)
            put("relativePath", relSaved)
            put("savedPath", relSaved)
            put("bytesWritten", dl.bytesWritten)
            put("mimeHint", DovetGuards.mimeHintForName(safeName))
            if (textPreview != null) {
                put("textPreview", textPreview)
                put("textTruncated", dl.bytesWritten > wantPreview.toLong())
            }
        }.toString()
    }

    fun builtinChannelsJson(defaultRoom: String): JsonArray = buildJsonArray {
        add(
            buildJsonObject {
                put("room", "")
                put("title", "设备互传")
                put("kind", "device_pair")
                put("subtitle", "手机与电脑实时互传")
                put("accent", "blue")
                put("pinned", true)
                put("builtin", true)
            },
        )
        add(
            buildJsonObject {
                put("room", defaultRoom)
                put("title", "Osmat")
                put("kind", "agent")
                put("subtitle", "Osma 产物交付与素材投喂")
                put("accent", "osmanthus")
                put("pinned", true)
                put("builtin", true)
            },
        )
    }
}
