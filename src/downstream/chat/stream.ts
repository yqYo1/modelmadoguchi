import { toGatewayError } from "../../errors";
import type { ChatFinishReason } from "../../ir/finish";
import type { IRStreamEvent, IRUsage } from "../../ir/types";
import { mergeUsage } from "../../ir/usage";
import { formatSseData } from "../../server/sse";
import { stringifyJson } from "../../util/json";
import { formatChatUsage, resolveChatFinishReason } from "./response";

export interface ChatStreamOptions {
  id: string;
  created: number;
  model: string;
  includeUsage: boolean;
}

interface ChatStreamState {
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  options: ChatStreamOptions;
  started: boolean;
  closed: boolean;
  sawToolCall: boolean;
  usage: IRUsage | undefined;
}

type ToolCallStartEvent = Extract<IRStreamEvent, { type: "tool_call_start" }>;
type ToolCallDeltaEvent = Extract<IRStreamEvent, { type: "tool_call_delta" }>;

function createStreamState(
  controller: ReadableStreamDefaultController<Uint8Array>,
  options: ChatStreamOptions,
): ChatStreamState {
  return {
    controller,
    encoder: new TextEncoder(),
    options,
    started: false,
    closed: false,
    sawToolCall: false,
    usage: undefined,
  };
}

function buildChunk(
  options: ChatStreamOptions,
  delta: Record<string, unknown>,
  finishReason: ChatFinishReason | null,
): Record<string, unknown> {
  return {
    id: options.id,
    object: "chat.completion.chunk",
    created: options.created,
    model: options.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function buildUsageChunk(options: ChatStreamOptions, usage: IRUsage): Record<string, unknown> {
  return {
    id: options.id,
    object: "chat.completion.chunk",
    created: options.created,
    model: options.model,
    choices: [],
    usage: formatChatUsage(usage),
  };
}

function emitFrame(state: ChatStreamState, frame: string): void {
  if (state.closed) return;
  try {
    state.controller.enqueue(state.encoder.encode(frame));
  } catch {
    state.closed = true;
  }
}

function emitPayload(state: ChatStreamState, payload: unknown): void {
  emitFrame(state, formatSseData(stringifyJson(payload)));
}

function emitDone(state: ChatStreamState): void {
  emitFrame(state, formatSseData("[DONE]"));
}

function closeStream(state: ChatStreamState): void {
  if (state.closed) return;
  state.closed = true;
  if (state.controller.desiredSize === null) return;
  state.controller.close();
}

function ensureRole(state: ChatStreamState): void {
  if (state.started) return;
  state.started = true;
  emitPayload(state, buildChunk(state.options, { role: "assistant" }, null));
}

function emitTerminal(state: ChatStreamState, finishReason: ChatFinishReason): void {
  emitPayload(state, buildChunk(state.options, {}, finishReason));
  if (state.options.includeUsage && state.usage !== undefined) {
    emitPayload(state, buildUsageChunk(state.options, state.usage));
  }
  emitDone(state);
  closeStream(state);
}

function emitErrorFrame(state: ChatStreamState, error: unknown): void {
  emitPayload(state, toGatewayError(error).toBody());
  closeStream(state);
}

function toolCallStartDelta(event: ToolCallStartEvent): Record<string, unknown> {
  return {
    index: event.index,
    id: event.id,
    type: "function",
    function: { name: event.name, arguments: "" },
  };
}

function toolCallArgumentsDelta(event: ToolCallDeltaEvent): Record<string, unknown> {
  return { index: event.index, function: { arguments: event.argumentsDelta } };
}

function handleEvent(state: ChatStreamState, event: IRStreamEvent): void {
  switch (event.type) {
    case "text_delta":
      ensureRole(state);
      emitPayload(state, buildChunk(state.options, { content: event.text }, null));
      return;
    case "reasoning_delta":
      ensureRole(state);
      emitPayload(state, buildChunk(state.options, { reasoning_content: event.text }, null));
      return;
    case "tool_call_start":
      ensureRole(state);
      state.sawToolCall = true;
      emitPayload(
        state,
        buildChunk(state.options, { tool_calls: [toolCallStartDelta(event)] }, null),
      );
      return;
    case "tool_call_delta":
      ensureRole(state);
      emitPayload(
        state,
        buildChunk(state.options, { tool_calls: [toolCallArgumentsDelta(event)] }, null),
      );
      return;
    case "usage":
      state.usage = mergeUsage(state.usage, event.usage);
      return;
    case "finish":
      ensureRole(state);
      state.usage = mergeUsage(state.usage, event.usage);
      emitTerminal(state, resolveChatFinishReason(event.finishReason, state.sawToolCall));
      return;
    case "error":
      emitErrorFrame(state, event.error);
      return;
    case "start":
    case "tool_call_end":
      return;
  }
}

async function runStream(
  events: AsyncIterable<IRStreamEvent>,
  state: ChatStreamState,
): Promise<void> {
  try {
    for await (const event of events) {
      if (state.closed) break;
      handleEvent(state, event);
      if (state.closed) break;
    }
    if (!state.closed) {
      ensureRole(state);
      emitTerminal(state, state.sawToolCall ? "tool_calls" : "stop");
    }
  } catch (error) {
    if (!state.closed) emitErrorFrame(state, error);
  }
}

/**
 * Write IR stream events as OpenAI Chat Completions SSE frames. The role chunk
 * is emitted before the first content chunk; `[DONE]` is only emitted after a
 * finish (or a clean end of stream). Mid-stream errors emit an error frame and
 * close the stream without `[DONE]`.
 */
export function createChatStream(
  events: AsyncIterable<IRStreamEvent>,
  options: ChatStreamOptions,
): ReadableStream<Uint8Array> {
  let state: ChatStreamState | undefined;
  return new ReadableStream<Uint8Array>({
    start: (controller) => {
      state = createStreamState(controller, options);
      return runStream(events, state);
    },
    cancel: () => {
      if (state !== undefined) state.closed = true;
    },
  });
}
