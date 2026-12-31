import type { IRFinishReason } from "../../ir/types";

export function mapAnthropicStopReason(
  stopReason: string | undefined,
  hasToolCalls: boolean,
): IRFinishReason {
  switch (stopReason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case undefined:
      return hasToolCalls ? "tool_calls" : "stop";
    default:
      return "other";
  }
}
