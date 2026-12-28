package dev.tanner.osmat

import dev.tanner.osmat.keepalive.buildSystemPrompt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OnDeviceAgentHelpersPersonaTest {
  @Test
  fun buildSystemPromptPrependsAssistantInstructionBeforeStartInstruction() {
    val prompt = buildSystemPrompt(
      startInstruction = "GLOBAL_START_INSTRUCTION",
      assistantInstruction = "PERSONA_INSTRUCTION",
      memoryBlock = "",
      skillsBlock = "",
      shizukuReady = false,
      termuxAvailable = false,
      screenControlEnabled = false,
      localMcpBlock = "",
    )
    val personaIndex = prompt.indexOf("PERSONA_INSTRUCTION")
    val globalIndex = prompt.indexOf("GLOBAL_START_INSTRUCTION")
    assertTrue("Expected persona instruction in system prompt", personaIndex >= 0)
    assertTrue("Expected global startInstruction after persona instruction", globalIndex > personaIndex)
  }

  @Test
  fun buildSystemPromptFallsBackCleanlyWhenAssistantInstructionIsBlank() {
    val prompt = buildSystemPrompt(
      startInstruction = "GLOBAL_ONLY_INSTRUCTION",
      assistantInstruction = "   ",
      memoryBlock = "",
      skillsBlock = "",
      shizukuReady = false,
      termuxAvailable = false,
      screenControlEnabled = false,
      localMcpBlock = "",
    )
    assertTrue("Expected global instruction in prompt", prompt.contains("GLOBAL_ONLY_INSTRUCTION"))
    assertEquals(-1, prompt.indexOf("PERSONA_INSTRUCTION"))
  }
}
