import { GatewayError } from "../../errors";
import { ensureToolCallId } from "../../ir/tool";
import type { IRFinishReason, IRStreamEvent, IRUsage } from "../../ir/types";
import { parseSseStream } from "../../server/sse";
import { getNumber, getRecord, getString, parseJsonObject } from "../../util/json";
import { anthropicStreamErrorEvent } from "./error";
import { mapAnthropicStopReason } from "./finish";
import { applyAnthropicUsage, parseAnthropicUsage } from "./usage";

interface AnthropicStreamState {
  started: boolean;
  finished: boolean;
  usage: IRUsage | undefined;
  stopReason: string | undefined;
  toolIndexes: Map<number, number>;
  nextToolIndex: number;
  sawToolCall: boolean;
}

function createState(): AnthropicStreamState {
  return {
    started: false,
    finished: false,
    usage: undefined,
    stopReason: undefined,
    toolIndexes: new Map<number, number>(),
    nextToolIndex: 0,
    sawToolCall: false,
  };
}

function invalidStreamError(): GatewayError {
  return new GatewayError({
    status: 502,
    message: "[anthropic] Invalid JSON in upstream stream",
    type: "server_error",
    code: "upstream_invalid_stream",
  });
}

function streamReadError(error: unknown): GatewayError {
  const detail = error instanceof Error ? error.message : "stream interrupted";
  return new GatewayError({
    status: 502,
    message: `[anthropic] Upstream stream failed: ${detail}`,
    type: "server_error",
    code: "upstream_stream_error",
    cause: error,
  });
}

function startEvent(id: string | undefined, model: string | undefined): IRStreamEvent {
  if (id !== undefined && model !== undefined) return { type: "start", id, model };
  if (id !== undefined) return { type: "start", id };
  if (model !== undefined) return { type: "start", model };
  return { type: "start" };
}

function finishEvent(finishReason: IRFinishReason, usage: IRUsage | undefined): IRStreamEvent {
  if (usage === undefined) return { type: "finish", finishReason };
  return { type: "finish", finishReason, usage };
}

function ensureStart(state: AnthropicStreamState, id?: string, model?: string): IRStreamEvent[] {
  if (state.started) return [];
  state.started = true;
  const resolvedId = id !== undefined && id.length > 0 ? id : undefined;
  const resolvedModel = model !== undefined && model.length > 0 ? model : undefined;
  return [startEvent(resolvedId, resolvedModel)];
}

function handleMessageStart(
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  const message = getRecord(payload, "message");
  if (message === undefined) return ensureStart(state);
  const events = ensureStart(state, getString(message, "id"), getString(message, "model"));
  const patch = parseAnthropicUsage(getRecord(message, "usage"));
  if (patch !== undefined) {
    state.usage = applyAnthropicUsage(state.usage, patch);
    if (state.usage !== undefined) events.push({ type: "usage", usage: state.usage });
  }
  return events;
}

function handleContentBlockStart(
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  const index = getNumber(payload, "index");
  const block = getRecord(payload, "content_block");
  if (index === undefined || block === undefined) return [];
  const blockType = getString(block, "type");
  if (blockType === "tool_use") {
    const toolIndex = state.nextToolIndex;
    state.nextToolIndex += 1;
    state.toolIndexes.set(index, toolIndex);
    state.sawToolCall = true;
    return [
      {
        type: "tool_call_start",
        index: toolIndex,
        id: ensureToolCallId(getString(block, "id")),
        name: getString(block, "name") ?? "",
      },
    ];
  }
  if (blockType === "text") {
    const text = getString(block, "text");
    return text !== undefined && text.length > 0 ? [{ type: "text_delta", text }] : [];
  }
  if (blockType === "thinking") {
    const thinking = getString(block, "thinking");
    return thinking !== undefined && thinking.length > 0
      ? [{ type: "reasoning_delta", text: thinking }]
      : [];
  }
  return [];
}

function handleContentBlockDelta(
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  const index = getNumber(payload, "index");
  const delta = getRecord(payload, "delta");
  if (index === undefined || delta === undefined) return [];
  const deltaType = getString(delta, "type");
  if (deltaType === "text_delta") {
    const text = getString(delta, "text");
    return text !== undefined && text.length > 0 ? [{ type: "text_delta", text }] : [];
  }
  if (deltaType === "thinking_delta") {
    const thinking = getString(delta, "thinking");
    return thinking !== undefined && thinking.length > 0
      ? [{ type: "reasoning_delta", text: thinking }]
      : [];
  }
  if (deltaType === "input_json_delta") {
    const partial = getString(delta, "partial_json");
    const toolIndex = state.toolIndexes.get(index);
    if (toolIndex === undefined || partial === undefined || partial.length === 0) return [];
    return [{ type: "tool_call_delta", index: toolIndex, argumentsDelta: partial }];
  }
  return [];
}

function handleContentBlockStop(
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  const index = getNumber(payload, "index");
  if (index === undefined) return [];
  const toolIndex = state.toolIndexes.get(index);
  if (toolIndex === undefined) return [];
  return [{ type: "tool_call_end", index: toolIndex }];
}

function handleMessageDelta(
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  const delta = getRecord(payload, "delta");
  if (delta !== undefined) {
    const stopReason = getString(delta, "stop_reason");
    if (stopReason !== undefined) state.stopReason = stopReason;
  }
  const patch = parseAnthropicUsage(getRecord(payload, "usage"));
  if (patch === undefined) return [];
  state.usage = applyAnthropicUsage(state.usage, patch);
  if (state.usage === undefined) return [];
  return [{ type: "usage", usage: state.usage }];
}

function handleMessageStop(state: AnthropicStreamState): IRStreamEvent[] {
  state.finished = true;
  return [finishEvent(mapAnthropicStopReason(state.stopReason, state.sawToolCall), state.usage)];
}

function handleErrorEvent(
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  state.finished = true;
  return [{ type: "error", error: anthropicStreamErrorEvent(payload) }];
}

function processEvent(
  name: string,
  payload: Record<string, unknown>,
  state: AnthropicStreamState,
): IRStreamEvent[] {
  switch (name) {
    case "message_start":
      return handleMessageStart(payload, state);
    case "ping":
      return [];
    case "error":
      return handleErrorEvent(payload, state);
    case "content_block_start":
      return [...ensureStart(state), ...handleContentBlockStart(payload, state)];
    case "content_block_delta":
      return [...ensureStart(state), ...handleContentBlockDelta(payload, state)];
    case "content_block_stop":
      return [...ensureStart(state), ...handleContentBlockStop(payload, state)];
    case "message_delta":
      return [...ensureStart(state), ...handleMessageDelta(payload, state)];
    case "message_stop":
      return [...ensureStart(state), ...handleMessageStop(state)];
    default:
      return [];
  }
}

/**
 * Parse an Anthropic Messages named-SSE stream into IR stream events. Stops at
 * `message_stop` or an `error` event, and emits `finish` at EOF when the stream
 * closes without `message_stop`.
 */
export async function* parseAnthropicStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<IRStreamEvent, void, void> {
  const state = createState();
  try {
    for await (const sseEvent of parseSseStream(stream)) {
      const data = sseEvent.data.trim();
      if (data.length === 0) continue;
      if (data === "[DONE]") break;
      const payload = parseJsonObject(data);
      if (payload === undefined) {
        yield { type: "error", error: invalidStreamError() };
        return;
      }
      const name = sseEvent.event ?? getString(payload, "type");
      if (name === undefined) continue;
      for (const event of processEvent(name, payload, state)) yield event;
      if (state.finished) return;
    }
  } catch (error) {
    yield { type: "error", error: streamReadError(error) };
    return;
  }
  yield finishEvent(mapAnthropicStopReason(state.stopReason, state.sawToolCall), state.usage);
}
