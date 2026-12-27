package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.net.URI

/**
 * OpenRouter host detection, origin-scoped `delta.reasoning_details` SSE accumulation,
 * and same-origin replay selection for [PhoneDirectWireClient] and [PhoneWireGeminiAndPayloads].
 *
 * Author: Tanner
 */
internal object PhoneWireOpenRouterReasoning {

    fun isOpenRouterHost(host: String): Boolean {
        val lower = host.trim().lowercase()
        return lower == "openrouter.ai" || lower.endsWith(".openrouter.ai")
    }

    fun resolveSupportedReasoningDetailsOrigin(baseUrl: String): String? {
        val trimmed = baseUrl.trim()
        if (trimmed.isEmpty()) return null
        val clean = trimmed.substringBefore('#').substringBefore('?').trimEnd('/')
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val path = uri.path?.lowercase()?.trimEnd('/').orEmpty()
        if (path.endsWith("/openai") || path.contains("/openai/") ||
            path.endsWith("/v1beta") || path.contains("/v1beta/")
        ) {
            return null
        }
        val host = uri.host?.lowercase().orEmpty()
        if (!isOpenRouterHost(host)) return null
        return HttpOriginGuard.extractNormalizedOrigin(trimmed).takeIf { it.isNotEmpty() }
    }

    fun selectForReplay(
        thinkingBlocks: List<PhoneDirectWireClient.AgentThinkingBlock>,
        targetBaseUrl: String,
    ): List<JsonObject> {
        if (thinkingBlocks.isEmpty()) return emptyList()
        val targetOrigin = resolveSupportedReasoningDetailsOrigin(targetBaseUrl) ?: return emptyList()
        val details = ArrayList<JsonObject>(thinkingBlocks.size)
        for (block in thinkingBlocks) {
            val detail = block.reasoningDetail ?: continue
            val sourceOrigin = HttpOriginGuard.extractNormalizedOrigin(block.reasoningDetailOrigin)
            if (sourceOrigin.isEmpty() || sourceOrigin != targetOrigin) continue
            details.add(detail)
        }
        return details
    }

    fun processChatDeltaThinking(st: PhoneWireSseProcessors.SseParseState, delta: JsonObject) {
        val plainThinking = delta["reasoning_content"].strOrNull()?.takeIf(String::isNotEmpty)
            ?: delta["reasoning"].strOrNull().orEmpty()
        val detailThinking = delta["reasoning_details"].arrOrNull()?.let(st.openRouterReasoning::push).orEmpty()
        val visible = plainThinking.ifEmpty { detailThinking }
        if (visible.isNotEmpty()) {
            st.emitThinking(visible, trackReasoning = true)
        }
    }

    internal class Accumulator(sourceBaseUrl: String = "") {
        private val sourceOrigin: String = HttpOriginGuard.extractNormalizedOrigin(sourceBaseUrl)

        private class Slot(
            val index: Int,
            val seq: Int,
            val type: String,
            var id: String?,
            val detail: LinkedHashMap<String, JsonElement>,
        )

        private val slots = LinkedHashMap<String, Slot>()
        private var nextSeq = 0

        fun push(items: JsonArray): String {
            val deltaText = StringBuilder()
            for (rawItem in items) {
                val item = rawItem.objOrNull() ?: continue
                val type = item["type"].strOrNull()?.trim().orEmpty()
                if (type != "reasoning.summary" && type != "reasoning.text" && type != "reasoning.encrypted") {
                    continue
                }
                val index = item["index"].intOrNull()
                val id = item["id"].strOrNull()?.takeIf { it.isNotEmpty() }

                var slot: Slot? = if (id != null) slots["$type:id:$id"] else null
                if (slot == null && index != null) {
                    val byIdx = slots["$type:idx:$index"]
                    if (byIdx != null && (id == null || byIdx.id == null || byIdx.id == id)) {
                        slot = byIdx
                    }
                }
                if (slot == null && index == null && id == null && type != "reasoning.encrypted") {
                    slot = slots["$type:idx:0"]
                }

                if (slot == null) {
                    val seq = nextSeq++
                    val slotIndex = index ?: if (type == "reasoning.encrypted") seq else 0
                    val key = when {
                        id != null -> "$type:id:$id"
                        index != null || type != "reasoning.encrypted" -> "$type:idx:$slotIndex"
                        else -> "$type:seq:$seq"
                    }
                    slot = Slot(slotIndex, seq, type, id, linkedMapOf("type" to JsonPrimitive(type)))
                    slots[key] = slot
                    if (id != null && index != null && !slots.containsKey("$type:idx:$index")) {
                        slots["$type:idx:$index"] = slot
                    }
                } else if (id != null && slot.id == null) {
                    slot.id = id
                    slots["$type:id:$id"] = slot
                }

                for ((k, v) in item) {
                    if (k == "text" || k == "summary" || k == "data" || k == "signature") continue
                    if (v !is JsonNull) slot.detail[k] = v
                }

                when (type) {
                    "reasoning.text" -> {
                        item["text"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { txt ->
                            val prev = slot.detail["text"].strOrNull().orEmpty()
                            slot.detail["text"] = JsonPrimitive(prev + txt)
                            deltaText.append(txt)
                        }
                        item["signature"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { sig ->
                            val prev = slot.detail["signature"].strOrNull().orEmpty()
                            if (prev != sig) slot.detail["signature"] = JsonPrimitive(prev + sig)
                        }
                    }
                    "reasoning.summary" -> {
                        item["summary"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { summary ->
                            val prev = slot.detail["summary"].strOrNull().orEmpty()
                            slot.detail["summary"] = JsonPrimitive(prev + summary)
                            deltaText.append(summary)
                        }
                    }
                    "reasoning.encrypted" -> {
                        item["data"].strOrNull()?.takeIf { it.isNotEmpty() }?.let { data ->
                            val prev = slot.detail["data"].strOrNull().orEmpty()
                            if (prev != data) slot.detail["data"] = JsonPrimitive(prev + data)
                        }
                    }
                }
            }
            return deltaText.toString()
        }

        fun finalize(): List<PhoneDirectWireClient.AgentThinkingBlock> {
            if (slots.isEmpty()) return emptyList()
            val unique = slots.values.distinct().sortedWith(compareBy<Slot> { it.index }.thenBy { it.seq })
            val blocks = ArrayList<PhoneDirectWireClient.AgentThinkingBlock>(unique.size)
            for (slot in unique) {
                val detailObj = JsonObject(LinkedHashMap(slot.detail))
                when (slot.type) {
                    "reasoning.encrypted" -> blocks.add(
                        PhoneDirectWireClient.AgentThinkingBlock(
                            redactedData = detailObj["data"].strOrNull().orEmpty(),
                            reasoningDetail = detailObj,
                            reasoningDetailOrigin = sourceOrigin,
                        ),
                    )
                    "reasoning.text" -> blocks.add(
                        PhoneDirectWireClient.AgentThinkingBlock(
                            thinking = detailObj["text"].strOrNull().orEmpty(),
                            signature = detailObj["signature"].strOrNull().orEmpty(),
                            reasoningDetail = detailObj,
                            reasoningDetailOrigin = sourceOrigin,
                        ),
                    )
                    else -> blocks.add(
                        PhoneDirectWireClient.AgentThinkingBlock(
                            thinking = detailObj["summary"].strOrNull().orEmpty(),
                            reasoningDetail = detailObj,
                            reasoningDetailOrigin = sourceOrigin,
                        ),
                    )
                }
            }
            return blocks
        }
    }
}
