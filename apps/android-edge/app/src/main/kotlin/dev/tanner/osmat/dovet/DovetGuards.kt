package dev.tanner.osmat.dovet

import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.Locale

/**
 * Pure outbound security fence, sidecar noise guard, URL transport policy, and path/MIME helpers
 * for Android Edge Dovet client.
 * Author: Tanner
 */
internal object DovetGuards {
    const val MAX_FILE_BYTES = 256L * 1024L * 1024L
    const val STREAM_CHUNK_BYTES = 64 * 1024

    class DovetUrlException(val code: String, override val message: String) : IllegalArgumentException(message)

    data class PullJailViolation(val status: Int, val code: String, val message: String)
    data class SafePullTarget(val rootDir: File, val destFile: File)

    val ROOM_RE = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$")
    val SENDER_RE = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
    val CACHE_UUID_RE = Regex("^[0-9a-f]{32}$", RegexOption.IGNORE_CASE)
    private val SCHEME_PREFIX_RE = Regex("^[A-Za-z][A-Za-z0-9+.-]*://")
    private val DRIVE_SEGMENT_RE = Regex("^[A-Za-z]:$")
    private val SHORT_83_SEGMENT_RE = Regex("~\\d+(?:\\.|$)")
    private val WIN_RESERVED_DEVICE_RE = Regex("^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\\..+)?$", RegexOption.IGNORE_CASE)
    private val IPV4_RE = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")
    private val HEX_WORD_RE = Regex("^[0-9a-f]{1,4}$", RegexOption.IGNORE_CASE)

    val SAFE_INLINE_EXTS = setOf(
        "png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "ico",
        "pdf", "txt", "md", "json", "mp4", "webm", "mp3", "wav", "ogg",
    )

    val TEXT_PREVIEW_EXTS = setOf(
        "txt", "md", "json", "yaml", "yml", "toml", "csv",
        "ts", "tsx", "js", "mjs", "py", "rs", "kt", "go", "java",
        "css", "html", "xml", "sql", "sh", "log",
    )

    private val SENSITIVE_BASENAMES = listOf(
        Regex("^(?:\\.env|.+\\.env)(?:\\..+)?$", RegexOption.IGNORE_CASE),
        Regex("^\\.dev\\.vars(?:\\..+)?$", RegexOption.IGNORE_CASE),
        Regex("^auth\\.json$", RegexOption.IGNORE_CASE),
        Regex("^credentials(?:\\..+)?\\.json$", RegexOption.IGNORE_CASE),
        Regex("^secrets?(?:\\..+)?$", RegexOption.IGNORE_CASE),
        Regex("^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk)(?:\\.pub)?$", RegexOption.IGNORE_CASE),
        Regex("^(?:local|keystore)\\.properties$", RegexOption.IGNORE_CASE),
        Regex("^(?:\\.npmrc|\\.pypirc|\\.netrc|_netrc|\\.git-credentials|kubeconfig)$", RegexOption.IGNORE_CASE),
        Regex("\\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfstate)$", RegexOption.IGNORE_CASE),
    )
    private val FORBIDDEN_PULL_SEGMENTS = setOf(".git", ".ssh", ".osmat-data")
    private val SENSITIVE_SEGMENTS = setOf(
        ".git", ".ssh", ".osmat-data", "node_modules",
        ".aws", ".kube", ".gnupg", ".docker", ".codex", ".claude", ".gemini",
    )
    private val SIDECAR_NOISE_PATTERNS = listOf(
        Regex("^sha(?:1|256|512)sums?(?:\\.[a-z0-9]+)?$", RegexOption.IGNORE_CASE),
        Regex("^checksums?(?:\\.[a-z0-9]+)?$", RegexOption.IGNORE_CASE),
        Regex("\\.(?:sha1|sha256|sha512|md5|sig|asc|idsig|map|pdb|d|tsbuildinfo|log|tmp|bak|swp)$", RegexOption.IGNORE_CASE),
        Regex("^output-metadata\\.json$", RegexOption.IGNORE_CASE),
        Regex("^(?:desktop\\.ini|thumbs\\.db|\\.ds_store)$", RegexOption.IGNORE_CASE),
    )

    internal fun canonicalizeHost(rawHost: String): String =
        rawHost.trim().removePrefix("[").removeSuffix("]").trimEnd('.').lowercase(Locale.US)

    internal fun parseIpv4Octets(host: String): IntArray? {
        val m = IPV4_RE.matchEntire(host) ?: return null
        val octets = IntArray(4) { idx -> m.groupValues[idx + 1].toIntOrNull() ?: return null }
        return if (octets.any { it !in 0..255 }) null else octets
    }

    private fun parseIpv6Half(side: String, allowIpv4Tail: Boolean): List<Int>? {
        if (side.isEmpty()) return emptyList()
        val parts = side.split(':')
        val words = ArrayList<Int>(parts.size + 1)
        for (i in parts.indices) {
            val part = parts[i]
            if (allowIpv4Tail && i == parts.lastIndex && '.' in part) {
                val octets = parseIpv4Octets(part) ?: return null
                words.add((octets[0] shl 8) or octets[1])
                words.add((octets[2] shl 8) or octets[3])
                continue
            }
            if (!HEX_WORD_RE.matches(part)) return null
            words.add(part.toInt(16))
        }
        return words
    }

    internal fun parseIpv6Words(rawHost: String): IntArray? {
        val host = rawHost.substringBefore('%')
        if (':' !in host) return null
        val halves = host.split("::")
        if (halves.size > 2) return null
        if (halves.size == 1) {
            val words = parseIpv6Half(halves[0], allowIpv4Tail = true) ?: return null
            return if (words.size == 8) words.toIntArray() else null
        }
        val left = parseIpv6Half(halves[0], allowIpv4Tail = false) ?: return null
        val right = parseIpv6Half(halves[1], allowIpv4Tail = true) ?: return null
        val missing = 8 - (left.size + right.size)
        if (missing < 1) return null
        return IntArray(8) { idx ->
            when {
                idx < left.size -> left[idx]
                idx < left.size + missing -> 0
                else -> right[idx - left.size - missing]
            }
        }
    }

    internal fun isCloudMetadataHost(hostLower: String): Boolean {
        if (hostLower == "metadata.google.internal" || hostLower == "metadata.goog") return true
        val v4 = parseIpv4Octets(hostLower)
        if (v4 != null) return v4[0] == 169 && v4[1] == 254
        val w = parseIpv6Words(hostLower) ?: return false
        val isLinkLocalV4Tail = w[6] == 0xa9fe
        // IPv6-mapped IPv4 (::ffff:169.254.0.0/112) & IPv4-compatible (::169.254.0.0/112)
        if (isLinkLocalV4Tail && w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0 && (w[5] == 0xffff || w[5] == 0)) {
            return true
        }
        // SIIT (::ffff:0:169.254.0.0/112)
        if (isLinkLocalV4Tail && w[0] == 0 && w[1] == 0 && w[2] == 0 && w[3] == 0 && w[4] == 0xffff && w[5] == 0) {
            return true
        }
        // NAT64 well-known prefix (64:ff9b::169.254.0.0/112)
        if (isLinkLocalV4Tail && w[0] == 0x0064 && w[1] == 0xff9b && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0) {
            return true
        }
        // AWS IPv6 IMDS (fd00:ec2::254)
        return w[0] == 0xfd00 && w[1] == 0x0ec2 && w[2] == 0 && w[3] == 0 && w[4] == 0 && w[5] == 0 && w[6] == 0 && w[7] == 0x0254
    }

    internal fun isAllowedPlaintextHost(rawHost: String): Boolean {
        val host = canonicalizeHost(rawHost)
        if (host == "localhost" || host == "127.0.0.1" || host == "::1" || host.endsWith(".ts.net") || host.endsWith(".local")) {
            return true
        }
        val octets = parseIpv4Octets(host) ?: return false
        val a = octets[0]
        val b = octets[1]
        return a == 127 || a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31) || (a == 100 && b in 64..127)
    }

    fun validateServerUrl(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty()) return ""
        val withScheme = if (SCHEME_PREFIX_RE.containsMatchIn(trimmed)) {
            if (!trimmed.startsWith("https://", ignoreCase = true) && !trimmed.startsWith("http://", ignoreCase = true)) {
                throw DovetUrlException("DOVET_INVALID_SCHEME", "Dovet 服务地址仅支持 http:// 或 https://。")
            }
            trimmed
        } else {
            "https://$trimmed"
        }
        val authorityPart = withScheme.substringAfter("://").substringBefore('/').substringBefore('?').substringBefore('#')
        if ('@' in authorityPart) {
            throw DovetUrlException("DOVET_CREDENTIALS_IN_URL", "禁止在 Dovet URL 中内嵌账号密码。")
        }
        val uri = runCatching { URI(withScheme) }.getOrNull()
            ?: throw DovetUrlException("DOVET_INVALID_URL", "Dovet 服务地址格式无效。")
        val scheme = uri.scheme?.lowercase(Locale.US)
        if (scheme != "https" && scheme != "http") {
            throw DovetUrlException("DOVET_INVALID_SCHEME", "Dovet 服务地址仅支持 http:// 或 https://。")
        }
        if (!uri.userInfo.isNullOrEmpty() || !uri.rawUserInfo.isNullOrEmpty()) {
            throw DovetUrlException("DOVET_CREDENTIALS_IN_URL", "禁止在 Dovet URL 中内嵌账号密码。")
        }
        val rawHost = uri.host?.takeIf { it.isNotBlank() } ?: run {
            val rawAuth = uri.rawAuthority?.trim().orEmpty()
            val fallbackHost = if (rawAuth.startsWith("[") && ']' in rawAuth) {
                rawAuth.substring(0, rawAuth.indexOf(']') + 1)
            } else {
                rawAuth.substringBefore(':')
            }
            if (fallbackHost.isNotEmpty() && isCloudMetadataHost(canonicalizeHost(fallbackHost))) {
                throw DovetUrlException("DOVET_METADATA_BLOCKED", "禁止将 Dovet 地址指向云实例元数据网段。")
            }
            throw DovetUrlException("DOVET_INVALID_URL", "Dovet 服务地址缺少主机名。")
        }
        val hostLower = canonicalizeHost(rawHost)
        if (isCloudMetadataHost(hostLower)) {
            throw DovetUrlException("DOVET_METADATA_BLOCKED", "禁止将 Dovet 地址指向云实例元数据网段。")
        }
        if (scheme == "http" && !isAllowedPlaintextHost(hostLower)) {
            throw DovetUrlException(
                "DOVET_HTTPS_REQUIRED",
                "公网 Dovet 服务必须使用 https://（仅本机回环、局域网或 Tailnet 允许明文 http://）。",
            )
        }
        val formattedHost = if (':' in hostLower) "[$hostLower]" else hostLower
        val portPart = if (uri.port > 0) ":${uri.port}" else ""
        val cleanPath = (uri.rawPath ?: "").trimEnd('/')
        return "$scheme://$formattedHost$portPart$cleanPath"
    }

    fun normalizeBaseUrl(raw: String): String = validateServerUrl(raw)

    fun normalizeRoom(raw: String?, fallback: String): String? {
        if (raw == null) return fallback
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed == "_default" || trimmed == "default") return ""
        return if (ROOM_RE.matches(trimmed)) trimmed.lowercase(Locale.US) else null
    }

    fun normalizeSenderId(raw: String?, defaultId: String): String {
        val trimmed = raw?.trim().orEmpty()
        return if (trimmed.isNotEmpty() && SENDER_RE.matches(trimmed)) trimmed.lowercase(Locale.US) else defaultId
    }

    fun checkOutboundPathSafety(relPath: String): String? {
        val norm = relPath.replace('\\', '/').trim().removePrefix("./").trimStart('/')
        if (norm.isEmpty() || norm.contains('\u0000')) return "文件路径无效。"
        val rawParts = norm.split('/').filter { it.isNotEmpty() }
        if (rawParts.isEmpty()) return "文件路径无效。"
        if (rawParts.any { it == ".." || it == "." }) return "路径越界：不允许包含相对跳级目录。"
        for ((idx, seg) in rawParts.withIndex()) {
            if (idx == 0 && DRIVE_SEGMENT_RE.matches(seg)) continue
            if (':' in seg) {
                return "安全围栏已拦截包含非法备用数据流标识符 (\":\") 的路径 \"$seg\"。"
            }
            if (SHORT_83_SEGMENT_RE.containsMatchIn(seg)) {
                return "安全围栏已拦截疑似 Windows 8.3 短文件名路径 \"$seg\"。"
            }
        }
        val parts = rawParts.mapIndexed { idx, seg ->
            if (idx == 0 && DRIVE_SEGMENT_RE.matches(seg)) seg else seg.trim().trimEnd('.', ' ')
        }
        if (parts.any { it.isEmpty() || it == "." || it == ".." }) {
            return "路径越界或包含非法尾随句点段。"
        }
        for (seg in parts.dropLast(1)) {
            if (seg.lowercase(Locale.US) in SENSITIVE_SEGMENTS) {
                return "安全围栏已拦截受保护目录 \"$seg\" 内的文件外发。"
            }
        }
        val base = parts.last()
        val baseLower = base.lowercase(Locale.US)
        if (baseLower in SENSITIVE_SEGMENTS || SENSITIVE_BASENAMES.any { it.containsMatchIn(base) }) {
            return "安全围栏已拦截敏感凭据或密钥文件 \"$base\" 外发。"
        }
        if (baseLower == "config.json" && parts.dropLast(1).any { it.equals("data", ignoreCase = true) }) {
            return "安全围栏已拦截 data/config.json 配置文件外发。"
        }
        return null
    }

    fun checkDeliverableQuality(relPath: String): String? {
        val leaf = relPath.replace('\\', '/').substringAfterLast('/').trim().trimEnd('.', ' ')
        if (leaf.isNotEmpty() && SIDECAR_NOISE_PATTERNS.any { it.containsMatchIn(leaf) }) {
            return "已拦截配套/中间文件 \"$leaf\"：只应向 Dovet 交付用户最终可直接使用或安装的简单成品（如 .apk / .docx / .pdf / 成图）。"
        }
        return null
    }

    fun sanitizeFileName(raw: String): String {
        val leaf = raw.replace('\\', '/').substringAfterLast('/')
        val cleaned = leaf.replace(Regex("[\\u0000-\\u001f\\u007f]"), "")
            .replace(Regex("[\\\\/:*?\"<>|]"), "_")
            .trim().trimEnd('.', ' ')
        if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") return "artifact.bin"
        val safeReserved = if (WIN_RESERVED_DEVICE_RE.matches(cleaned)) "_$cleaned" else cleaned
        val sliced = safeReserved.take(160).trim().trimEnd('.', ' ')
        return if (sliced.isEmpty() || sliced == "." || sliced == "..") "artifact.bin" else sliced
    }

    fun withRoom(base: String, path: String, room: String): String =
        if (room.isEmpty()) "$base$path" else "$base$path?room=${URLEncoder.encode(room, StandardCharsets.UTF_8.name())}"

    fun isWithinDir(root: File, target: File): Boolean =
        target == root || target.path.startsWith(root.path + File.separator)

    fun isStrictlyWithinDir(root: File, target: File): Boolean =
        target != root && target.path.startsWith(root.path + File.separator)

    fun validatePullRelativePath(rawPath: String): PullJailViolation? {
        if ('\u0000' in rawPath) {
            return PullJailViolation(400, "DOVET_INVALID_DEST_PATH", "目标路径包含非法空字节。")
        }
        val cleanRel = rawPath.trim().replace('\\', '/').trimStart('/')
        if (cleanRel.isEmpty()) {
            return PullJailViolation(400, "DOVET_INVALID_DEST_PATH", "目标保存路径非法。")
        }
        val rawParts = cleanRel.split('/').filter { it.isNotEmpty() }
        if (rawParts.isEmpty()) {
            return PullJailViolation(400, "DOVET_INVALID_DEST_PATH", "目标保存路径非法。")
        }
        for (seg in rawParts) {
            if (seg == ".." || seg == ".") {
                return PullJailViolation(400, "DOVET_INVALID_DEST_PATH", "目标保存路径不允许包含相对目录段。")
            }
            if (':' in seg) {
                return PullJailViolation(403, "DOVET_FORBIDDEN_PATH", "保存目标路径包含非法备用数据流标识符 (\":\") \"$seg\"。")
            }
            if (SHORT_83_SEGMENT_RE.containsMatchIn(seg)) {
                return PullJailViolation(403, "DOVET_FORBIDDEN_PATH", "保存目标路径包含疑似 Windows 8.3 短文件名 \"$seg\"。")
            }
            val canon = seg.trim().trimEnd('.', ' ')
            if (canon.isEmpty() || canon == "." || canon == "..") {
                return PullJailViolation(400, "DOVET_INVALID_DEST_PATH", "目标保存路径包含非法尾随句点段。")
            }
            if (canon.lowercase(Locale.US) in FORBIDDEN_PULL_SEGMENTS) {
                return PullJailViolation(403, "DOVET_FORBIDDEN_PATH", "禁止写入受保护目录 \"$canon\"。")
            }
        }
        return null
    }

    fun resolveSafePullDestination(
        workspaceRoot: File,
        destPath: String?,
        safeFileName: String,
    ): Pair<SafePullTarget?, PullJailViolation?> {
        val rawDest = if (destPath != null && destPath.trim().isNotEmpty()) {
            destPath
        } else {
            ".dovet-inbox/$safeFileName"
        }
        validatePullRelativePath(rawDest)?.let { return null to it }
        val cleanRel = rawDest.trim().replace('\\', '/').trimStart('/')

        val rootPath = if (Files.exists(workspaceRoot.toPath())) {
            workspaceRoot.toPath().toRealPath()
        } else {
            workspaceRoot.canonicalFile.toPath().normalize()
        }
        val destPathObj = rootPath.resolve(cleanRel).normalize()
        val rootDir = rootPath.toFile()
        val destFile = destPathObj.toFile()
        if (!isStrictlyWithinDir(rootDir, destFile) || !destPathObj.startsWith(rootPath) || destPathObj == rootPath) {
            return null to PullJailViolation(403, "DOVET_PATH_OUTSIDE_WORKSPACE", "保存路径超出工作区目录边界。")
        }
        val relNormalized = rootPath.relativize(destPathObj).toString().replace('\\', '/')
        validatePullRelativePath(relNormalized)?.let { return null to it }

        if (Files.isSymbolicLink(destPathObj)) {
            return null to PullJailViolation(403, "DOVET_SYMLINK_ESCAPE", "目标路径为符号链接，已拒绝覆盖写入。")
        }
        if (Files.isDirectory(destPathObj, LinkOption.NOFOLLOW_LINKS)) {
            return null to PullJailViolation(400, "DOVET_INVALID_DEST_PATH", "目标保存路径是目录而非文件。")
        }

        // Walk ancestors from dest parent up to rootPath before mkdirs() to block dangling or escaping symlink parents.
        var probe = destPathObj.parent
        var closestExisting: java.nio.file.Path? = null
        while (probe != null && probe != rootPath) {
            if (Files.isSymbolicLink(probe)) {
                return null to PullJailViolation(403, "DOVET_SYMLINK_ESCAPE", "目标父目录包含符号链接，已拦截。")
            }
            if (closestExisting == null && Files.exists(probe, LinkOption.NOFOLLOW_LINKS)) {
                closestExisting = probe
            }
            probe = probe.parent
        }
        if (closestExisting != null) {
            val realAncestor = closestExisting.toRealPath()
            if (!realAncestor.startsWith(rootPath)) {
                return null to PullJailViolation(403, "DOVET_SYMLINK_ESCAPE", "目标父目录符号链接指向工作区外部，已拦截。")
            }
            if (realAncestor != rootPath) {
                val relAncestor = rootPath.relativize(realAncestor).toString().replace('\\', '/')
                validatePullRelativePath(relAncestor)?.let { return null to it }
            }
        }
        return SafePullTarget(rootDir = rootDir, destFile = destFile) to null
    }

    fun decodeHtmlText(raw: String): String = raw
        .replace("\r\n", "\n")
        .replace(Regex("<br\\s*/?>", RegexOption.IGNORE_CASE), "\n")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")

    fun maskSecret(secret: String): String {
        val t = secret.trim()
        if (t.isEmpty()) return ""
        if (t.length <= 8) return "••••"
        return "${t.take(4)}••••${t.takeLast(4)}"
    }

    fun mimeHintForName(fileName: String): String = when (fileName.substringAfterLast('.', "").lowercase()) {
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        "pdf" -> "application/pdf"
        "txt", "log" -> "text/plain; charset=utf-8"
        "md" -> "text/markdown; charset=utf-8"
        "json" -> "application/json; charset=utf-8"
        "apk" -> "application/vnd.android.package-archive"
        else -> "application/octet-stream"
    }
}
