import type { IRFinishReason } from "./types";

export type ChatFinishReason = "stop" | "length" | "tool_calls" | "content_filter";

export function toChatFinishReason(reason: IRFinishReason): ChatFinishReason {
  switch (reason) {
    case "length":
      return "length";
    case "tool_calls":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    case "stop":
    case "other":
      return "stop";
  }
}

export interface ResponsesStatus {
  status: "completed" | "incomplete";
  incompleteReason?: "max_output_tokens" | "content_filter";
}

export function toResponsesStatus(reason: IRFinishReason): ResponsesStatus {
  if (reason === "length") return { status: "incomplete", incompleteReason: "max_output_tokens" };
  if (reason === "content_filter") {
    return { status: "incomplete", incompleteReason: "content_filter" };
  }
  return { status: "completed" };
}
