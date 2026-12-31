import type { IRFinishReason } from "../../ir/types";

const CONTENT_FILTER_REASONS = new Set<string>([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
]);

function baseFinishReason(finishReason: string | undefined): IRFinishReason {
  if (finishReason === undefined || finishReason === "STOP") return "stop";
  if (finishReason === "MAX_TOKENS") return "length";
  if (CONTENT_FILTER_REASONS.has(finishReason)) return "content_filter";
  return "other";
}

/**
 * Gemini `finishReason` is not a tool-call signal: function calls are detected
 * from the response parts. `promptFeedback.blockReason` wins as content_filter.
 */
export function mapGoogleFinishReason(
  finishReason: string | undefined,
  hasToolCalls: boolean,
  blocked: boolean,
): IRFinishReason {
  if (blocked) return "content_filter";
  const base = baseFinishReason(finishReason);
  if (hasToolCalls && (base === "stop" || base === "other")) return "tool_calls";
  return base;
}
