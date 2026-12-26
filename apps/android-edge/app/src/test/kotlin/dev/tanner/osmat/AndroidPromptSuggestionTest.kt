package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AndroidPromptSuggestionTest {
    @Test
    fun `suggestion does not delay turn completion and belongs to the source session`() = runBlocking {
        val prediction = CompletableDeferred<String>()
        val terminal = CompletableDeferred<Unit>()
        AndroidRunRegistry(onRunEvent = { _, event, _ ->
            if (event == "run_done") terminal.complete(Unit)
        }).use { registry ->
            registry.startDetachedRun("run", "source") { handle ->
                handle.schedulePromptSuggestion("answer") { prediction.await() }
                handle.publishEvent("run_done", """{"type":"run_done"}""")
            }
            withTimeout(3_000) { terminal.await() }
            assertNull(registry.getPromptSuggestion("run", "other"))
            prediction.complete("运行测试")
            val result = registry.getPromptSuggestion("run", "source")
            assertEquals(JsonPrimitive("answer"), result?.get("sourceEntryId"))
            assertEquals(JsonPrimitive("运行测试"), result?.get("text"))
        }
    }
}
