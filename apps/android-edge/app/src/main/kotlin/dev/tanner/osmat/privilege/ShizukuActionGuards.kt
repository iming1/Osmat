package dev.tanner.osmat.privilege

import kotlin.math.roundToInt

/**
 * Pure screen-drift and coordinate parsing/clamping helpers shared by [ShizukuStepExecutor].
 *
 * Author: Tanner
 */
internal object ShizukuActionGuards {
    private val WHITESPACE_REGEX = Regex("\\s+")
    private const val DEFAULT_SWIPE_DURATION_MS = 320L
    private const val MIN_SWIPE_DURATION_MS = 50L
    private const val MAX_SWIPE_DURATION_MS = 5_000L

    internal data class TapCoordinates(
        val x: Int,
        val y: Int,
    )

    internal data class SwipeCommand(
        val x1: Int,
        val y1: Int,
        val x2: Int,
        val y2: Int,
        val durationMs: Long,
    )

    internal sealed interface ParseResult<out T> {
        data class Valid<T>(val value: T) : ParseResult<T>
        data class Invalid(val detail: String) : ParseResult<Nothing>
    }

    internal fun hasScreenDrifted(
        observed: ShizukuUiTreeParser.ParsedUiScreen,
        currentScreen: ShizukuUiTreeParser.ParsedUiScreen,
        displayId: Int,
    ): Boolean = observed.displayId != displayId ||
        observed.width != currentScreen.width ||
        observed.height != currentScreen.height ||
        observed.packageName != currentScreen.packageName ||
        observed.activity != currentScreen.activity

    internal fun clampCoordinate(value: Int, displayExtent: Int): Int =
        value.coerceIn(0, (displayExtent - 1).coerceAtLeast(0))

    internal fun parseTapCoordinates(
        arg: String,
        actionLine: String,
        screenW: Int,
        screenH: Int,
    ): ParseResult<TapCoordinates> {
        val parts = arg.split(WHITESPACE_REGEX)
        if (parts.size != 2) {
            return ParseResult.Invalid("Expected `tap #id`, `tap \"text\"`, or `tap x y`: $actionLine")
        }
        val rawX = parts[0].toDoubleOrNull()?.takeIf { it.isFinite() }
            ?: return ParseResult.Invalid("Invalid X in $actionLine")
        val rawY = parts[1].toDoubleOrNull()?.takeIf { it.isFinite() }
            ?: return ParseResult.Invalid("Invalid Y in $actionLine")
        val px = if ('.' in parts[0] && rawX in 0.0..1.0) (rawX * screenW).roundToInt() else rawX.roundToInt()
        val py = if ('.' in parts[1] && rawY in 0.0..1.0) (rawY * screenH).roundToInt() else rawY.roundToInt()
        return ParseResult.Valid(
            TapCoordinates(
                x = clampCoordinate(px, screenW),
                y = clampCoordinate(py, screenH),
            ),
        )
    }

    internal fun parseSwipeCommand(
        rawArgs: String,
        actionLine: String,
        screenW: Int,
        screenH: Int,
    ): ParseResult<SwipeCommand> {
        val nums = rawArgs.trim().split(WHITESPACE_REGEX)
        if (nums.size !in 4..5) {
            return ParseResult.Invalid("Expected `swipe x1 y1 x2 y2 [ms]`: $actionLine")
        }
        val x1 = nums[0].toIntOrNull() ?: return ParseResult.Invalid("Invalid swipe x1")
        val y1 = nums[1].toIntOrNull() ?: return ParseResult.Invalid("Invalid swipe y1")
        val x2 = nums[2].toIntOrNull() ?: return ParseResult.Invalid("Invalid swipe x2")
        val y2 = nums[3].toIntOrNull() ?: return ParseResult.Invalid("Invalid swipe y2")
        val durationMs = (nums.getOrNull(4)?.toLongOrNull() ?: DEFAULT_SWIPE_DURATION_MS)
            .coerceIn(MIN_SWIPE_DURATION_MS, MAX_SWIPE_DURATION_MS)
        return ParseResult.Valid(
            SwipeCommand(
                x1 = clampCoordinate(x1, screenW),
                y1 = clampCoordinate(y1, screenH),
                x2 = clampCoordinate(x2, screenW),
                y2 = clampCoordinate(y2, screenH),
                durationMs = durationMs,
            ),
        )
    }
}
