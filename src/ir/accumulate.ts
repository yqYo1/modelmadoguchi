import { mergeUsage } from "./usage";
import type {
  IRContentPart,
  IRFinishReason,
  IRMessage,
  IRResponse,
  IRStreamEvent,
  IRUsage,
} from "./types";

export interface ResponseAccumulator {
  push(event: IRStreamEvent): void;
  toResponse(): IRResponse;
  hasFinish(): boolean;
  hasError(): boolean;
}

interface ToolCallState {
  id: string;
  name: string;
  arguments: string;
}

interface AccumulatorState {
  id: string | undefined;
  model: string | undefined;
  text: string;
  reasoning: string;
  toolCalls: Map<number, ToolCallState>;
  usage: IRUsage | undefined;
  finishReason: IRFinishReason | undefined;
  sawError: boolean;
}

function applyEvent(state: AccumulatorState, event: IRStreamEvent): void {
  switch (event.type) {
    case "start":
      if (event.id !== undefined) state.id = event.id;
      if (event.model !== undefined) state.model = event.model;
      break;
    case "text_delta":
      state.text += event.text;
      break;
    case "reasoning_delta":
      state.reasoning += event.text;
      break;
    case "tool_call_start":
      state.toolCalls.set(event.index, { id: event.id, name: event.name, arguments: "" });
      break;
    case "tool_call_delta": {
      const call = state.toolCalls.get(event.index);
      if (call !== undefined) call.arguments += event.argumentsDelta;
      break;
    }
    case "usage":
      state.usage = mergeUsage(state.usage, event.usage);
      break;
    case "finish":
      state.finishReason = event.finishReason;
      state.usage = mergeUsage(state.usage, event.usage);
      break;
    case "error":
      state.sawError = true;
      break;
    case "tool_call_end":
      break;
  }
}

function buildResponse(state: AccumulatorState): IRResponse {
  const content: IRContentPart[] = [];
  if (state.reasoning.length > 0) content.push({ type: "reasoning", text: state.reasoning });
  if (state.text.length > 0) content.push({ type: "text", text: state.text });
  const sorted = [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, call] of sorted) {
    content.push({ type: "tool_call", id: call.id, name: call.name, arguments: call.arguments });
  }
  const response: IRResponse = {
    content,
    finishReason: state.finishReason ?? (state.toolCalls.size > 0 ? "tool_calls" : "stop"),
  };
  if (state.id !== undefined) response.id = state.id;
  if (state.model !== undefined) response.model = state.model;
  if (state.usage !== undefined) response.usage = state.usage;
  return response;
}

/**
 * Fold a stream of IR events into a complete IR response. Used for
 * non-incremental final payloads (Responses `response.completed`) and for
 * storing conversation state after a stream finishes.
 */
export function createResponseAccumulator(): ResponseAccumulator {
  const state: AccumulatorState = {
    id: undefined,
    model: undefined,
    text: "",
    reasoning: "",
    toolCalls: new Map<number, ToolCallState>(),
    usage: undefined,
    finishReason: undefined,
    sawError: false,
  };
  return {
    push: (event) => applyEvent(state, event),
    toResponse: () => buildResponse(state),
    hasFinish: () => state.finishReason !== undefined,
    hasError: () => state.sawError,
  };
}

export function responseToAssistantMessage(response: IRResponse): IRMessage {
  return { role: "assistant", content: response.content };
}
