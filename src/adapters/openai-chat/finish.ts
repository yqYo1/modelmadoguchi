import type { IRFinishReason } from "../../ir/types";

/** Map an OpenAI Chat `finish_reason` to the IR finish reason. */
export function mapChatFinishReason(
  value: string | undefined,
  hasToolCalls: boolean,
): IRFinishReason {
  if (value === undefined || value.length === 0) return hasToolCalls ? "tool_calls" : "stop";
  switch (value) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return "other";
  }
}
