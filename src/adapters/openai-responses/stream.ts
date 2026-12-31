import { GatewayError } from "../../errors";
import { ensureToolCallId } from "../../ir/tool";
import type { IRContentPart, IRStreamEvent, IRToolCallPart, IRUsage } from "../../ir/types";
import { parseSseStream } from "../../server/sse";
import { getArray, getNumber, getRecord, getString, parseJsonObject } from "../../util/json";
import { errorFromFailedResponse, errorFromStreamErrorEvent, openAIErrorMessage } from "./errors";
import { deriveFinishReason, incompleteReasonOf, parseResponsesOutput } from "./items";
import { parseResponsesUsage } from "./usage";

interface ResponsesToolState {
  id: string | undefined;
  name: string;
  irIndex: number | undefined;
  pendingArgs: string;
  emittedArgs: boolean;
  ended: boolean;
}

interface ResponsesStreamState {
  started: boolean;
  nextToolIndex: number;
  tools: Map<number, ResponsesToolState>;
  itemIndexes: Map<string, number>;
  sawText: boolean;
  sawReasoning: boolean;
  sawTool: boolean;
  usage: IRUsage | undefined;
  terminal: boolean;
}

type ResponsesEventHandler = (
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
) => IRStreamEvent[];

function createStreamState(): ResponsesStreamState {
  return {
    started: false,
    nextToolIndex: 0,
    tools: new Map(),
    itemIndexes: new Map(),
    sawText: false,
    sawReasoning: false,
    sawTool: false,
    usage: undefined,
    terminal: false,
  };
}

function finishEvent(
  finishReason: "stop" | "length" | "tool_calls" | "content_filter" | "other",
  usage: IRUsage | undefined,
): IRStreamEvent {
  return usage === undefined
    ? { type: "finish", finishReason }
    : { type: "finish", finishReason, usage };
}

function invalidStreamError(): GatewayError {
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage("Invalid JSON in upstream stream"),
    type: "server_error",
    code: "upstream_invalid_stream",
  });
}

function streamReadError(error: unknown): GatewayError {
  const detail = error instanceof Error ? error.message : "stream interrupted";
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage(`Upstream stream failed: ${detail}`),
    type: "server_error",
    code: "upstream_stream_error",
    cause: error,
  });
}

function ensureStart(
  state: ResponsesStreamState,
  response: Record<string, unknown> | undefined,
  events: IRStreamEvent[],
): void {
  if (state.started) return;
  state.started = true;
  const id = response !== undefined ? getString(response, "id") : undefined;
  const model = response !== undefined ? getString(response, "model") : undefined;
  events.push({
    type: "start",
    ...(id !== undefined ? { id } : {}),
    ...(model !== undefined ? { model } : {}),
  });
}

function observeTool(state: ResponsesStreamState, outputIndex: number): ResponsesToolState {
  state.sawTool = true;
  const existing = state.tools.get(outputIndex);
  if (existing !== undefined) return existing;
  const tool: ResponsesToolState = {
    id: undefined,
    name: "",
    irIndex: undefined,
    pendingArgs: "",
    emittedArgs: false,
    ended: false,
  };
  state.tools.set(outputIndex, tool);
  return tool;
}

function toolKeyForPayload(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): number | undefined {
  const outputIndex = getNumber(payload, "output_index");
  if (outputIndex !== undefined) return outputIndex;
  const itemId = getString(payload, "item_id");
  if (itemId === undefined) return undefined;
  return state.itemIndexes.get(itemId);
}

function resolveToolForItem(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
  item: Record<string, unknown>,
): ResponsesToolState | undefined {
  const outputIndex = getNumber(payload, "output_index");
  const itemId = getString(item, "id") ?? getString(payload, "item_id");
  if (outputIndex !== undefined) {
    if (itemId !== undefined) state.itemIndexes.set(itemId, outputIndex);
    return observeTool(state, outputIndex);
  }
  if (itemId === undefined) return undefined;
  const mapped = state.itemIndexes.get(itemId);
  return mapped !== undefined ? observeTool(state, mapped) : undefined;
}

function applyToolIdentity(tool: ResponsesToolState, item: Record<string, unknown>): void {
  const id = getString(item, "call_id") ?? getString(item, "id");
  if (id !== undefined && id.length > 0) tool.id = id;
  const name = getString(item, "name");
  if (name !== undefined && name.length > 0) tool.name = name;
}

function pushToolArgs(tool: ResponsesToolState, delta: string, events: IRStreamEvent[]): void {
  if (tool.irIndex === undefined) {
    tool.pendingArgs += delta;
    return;
  }
  tool.emittedArgs = true;
  events.push({ type: "tool_call_delta", index: tool.irIndex, argumentsDelta: delta });
}

function startTool(
  state: ResponsesStreamState,
  tool: ResponsesToolState,
  events: IRStreamEvent[],
): void {
  const irIndex = state.nextToolIndex;
  state.nextToolIndex += 1;
  tool.irIndex = irIndex;
  events.push({
    type: "tool_call_start",
    index: irIndex,
    id: ensureToolCallId(tool.id, "call_"),
    name: tool.name,
  });
  if (tool.pendingArgs.length > 0) {
    tool.emittedArgs = true;
    events.push({ type: "tool_call_delta", index: irIndex, argumentsDelta: tool.pendingArgs });
    tool.pendingArgs = "";
  }
}

function handleCreated(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const events: IRStreamEvent[] = [];
  ensureStart(state, getRecord(payload, "response"), events);
  return events;
}

function handleTextDelta(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const delta = getString(payload, "delta");
  if (delta === undefined || delta.length === 0) return [];
  state.sawText = true;
  return [{ type: "text_delta", text: delta }];
}

function handleReasoningDelta(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const delta = getString(payload, "delta");
  if (delta === undefined || delta.length === 0) return [];
  state.sawReasoning = true;
  return [{ type: "reasoning_delta", text: delta }];
}

function handleItemAdded(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const item = getRecord(payload, "item");
  if (item === undefined || getString(item, "type") !== "function_call") return [];
  const outputIndex = getNumber(payload, "output_index");
  if (outputIndex === undefined) return [];
  const itemId = getString(item, "id");
  if (itemId !== undefined) state.itemIndexes.set(itemId, outputIndex);
  const tool = observeTool(state, outputIndex);
  applyToolIdentity(tool, item);
  const events: IRStreamEvent[] = [];
  if (tool.irIndex === undefined && tool.name.length > 0) startTool(state, tool, events);
  const initialArgs = getString(item, "arguments");
  if (initialArgs !== undefined && initialArgs.length > 0) {
    pushToolArgs(tool, initialArgs, events);
  }
  return events;
}

function handleArgsDelta(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const key = toolKeyForPayload(state, payload);
  if (key === undefined) return [];
  const delta = getString(payload, "delta");
  if (delta === undefined || delta.length === 0) return [];
  const tool = observeTool(state, key);
  const events: IRStreamEvent[] = [];
  pushToolArgs(tool, delta, events);
  if (tool.irIndex === undefined && tool.name.length > 0) startTool(state, tool, events);
  return events;
}

function handleArgsDone(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const key = toolKeyForPayload(state, payload);
  if (key === undefined) return [];
  const tool = observeTool(state, key);
  const events: IRStreamEvent[] = [];
  const full = getString(payload, "arguments");
  if (full !== undefined && full.length > 0) {
    if (tool.irIndex === undefined) tool.pendingArgs = full;
    else if (!tool.emittedArgs) pushToolArgs(tool, full, events);
  }
  if (tool.irIndex === undefined && tool.name.length > 0) startTool(state, tool, events);
  return events;
}

function handleItemDone(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  const item = getRecord(payload, "item");
  if (item === undefined || getString(item, "type") !== "function_call") return [];
  const tool = resolveToolForItem(state, payload, item);
  if (tool === undefined) return [];
  applyToolIdentity(tool, item);
  const events: IRStreamEvent[] = [];
  const full = getString(item, "arguments");
  if (tool.irIndex === undefined) {
    if (full !== undefined && full.length > 0) tool.pendingArgs = full;
    if (tool.name.length > 0) startTool(state, tool, events);
  } else if (!tool.emittedArgs && full !== undefined && full.length > 0) {
    pushToolArgs(tool, full, events);
  }
  if (tool.irIndex !== undefined && !tool.ended) {
    tool.ended = true;
    events.push({ type: "tool_call_end", index: tool.irIndex });
  }
  return events;
}

function shouldStartTool(tool: ResponsesToolState): boolean {
  return tool.name.length > 0 || tool.id !== undefined || tool.pendingArgs.length > 0;
}

function flushTools(state: ResponsesStreamState, events: IRStreamEvent[]): void {
  const entries = [...state.tools.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, tool] of entries) {
    if (tool.irIndex === undefined && shouldStartTool(tool)) startTool(state, tool, events);
    if (tool.irIndex !== undefined && !tool.ended) {
      tool.ended = true;
      events.push({ type: "tool_call_end", index: tool.irIndex });
    }
  }
}

function emitFallbackToolCall(
  state: ResponsesStreamState,
  part: IRToolCallPart,
  events: IRStreamEvent[],
): void {
  state.sawTool = true;
  const index = state.nextToolIndex;
  state.nextToolIndex += 1;
  events.push({ type: "tool_call_start", index, id: part.id, name: part.name });
  if (part.arguments.length > 0) {
    events.push({ type: "tool_call_delta", index, argumentsDelta: part.arguments });
  }
  events.push({ type: "tool_call_end", index });
}

interface FallbackFlags {
  wantText: boolean;
  wantReasoning: boolean;
  wantTools: boolean;
}

function emitFallbackPart(
  state: ResponsesStreamState,
  part: IRContentPart,
  flags: FallbackFlags,
  events: IRStreamEvent[],
): void {
  if (part.type === "text" && flags.wantText && part.text.length > 0) {
    events.push({ type: "text_delta", text: part.text });
  } else if (part.type === "reasoning" && flags.wantReasoning && part.text.length > 0) {
    events.push({ type: "reasoning_delta", text: part.text });
  } else if (part.type === "tool_call" && flags.wantTools) {
    emitFallbackToolCall(state, part, events);
  }
}

function emitFallbackContent(
  state: ResponsesStreamState,
  response: Record<string, unknown>,
  events: IRStreamEvent[],
): void {
  const output = getArray(response, "output");
  if (output === undefined) return;
  const flags: FallbackFlags = {
    wantText: !state.sawText,
    wantReasoning: !state.sawReasoning,
    wantTools: !state.sawTool,
  };
  for (const part of parseResponsesOutput(output)) {
    emitFallbackPart(state, part, flags, events);
  }
}

function handleTerminal(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
  isIncomplete: boolean,
): IRStreamEvent[] {
  const events: IRStreamEvent[] = [];
  const response = getRecord(payload, "response");
  ensureStart(state, response, events);
  if (response !== undefined) emitFallbackContent(state, response, events);
  flushTools(state, events);
  const usage = response !== undefined ? parseResponsesUsage(response.usage) : undefined;
  if (usage !== undefined) {
    state.usage = usage;
    events.push({ type: "usage", usage });
  }
  const status = isIncomplete
    ? "incomplete"
    : response !== undefined
      ? getString(response, "status")
      : undefined;
  const reason = response !== undefined ? incompleteReasonOf(response) : undefined;
  const finishReason = deriveFinishReason(status, reason, state.sawTool);
  state.terminal = true;
  events.push(finishEvent(finishReason, state.usage));
  return events;
}

function handleFailed(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  state.terminal = true;
  return [{ type: "error", error: errorFromFailedResponse(getRecord(payload, "response")) }];
}

function handleErrorEvent(
  state: ResponsesStreamState,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  state.terminal = true;
  return [{ type: "error", error: errorFromStreamErrorEvent(payload) }];
}

const HANDLERS: Readonly<Record<string, ResponsesEventHandler>> = {
  "response.created": handleCreated,
  "response.in_progress": handleCreated,
  "response.output_item.added": handleItemAdded,
  "response.output_item.done": handleItemDone,
  "response.function_call_arguments.delta": handleArgsDelta,
  "response.function_call_arguments.done": handleArgsDone,
  "response.output_text.delta": handleTextDelta,
  "response.refusal.delta": handleTextDelta,
  "response.reasoning_summary_text.delta": handleReasoningDelta,
  "response.reasoning_text.delta": handleReasoningDelta,
  "response.completed": (state, payload) => handleTerminal(state, payload, false),
  "response.incomplete": (state, payload) => handleTerminal(state, payload, true),
  "response.failed": handleFailed,
  error: handleErrorEvent,
};

function providesStartInfo(eventName: string): boolean {
  return (
    eventName === "response.created" ||
    eventName === "response.in_progress" ||
    eventName === "response.completed" ||
    eventName === "response.incomplete"
  );
}

function shouldAutoStart(state: ResponsesStreamState, eventName: string): boolean {
  if (state.started) return false;
  if (eventName === "error" || eventName === "response.failed") return false;
  return !providesStartInfo(eventName);
}

function processEvent(
  state: ResponsesStreamState,
  eventName: string | undefined,
  payload: Record<string, unknown>,
): IRStreamEvent[] {
  if (eventName === undefined) return [];
  const handler = HANDLERS[eventName];
  if (handler === undefined) return [];
  const events: IRStreamEvent[] = [];
  if (shouldAutoStart(state, eventName)) ensureStart(state, undefined, events);
  for (const event of handler(state, payload)) events.push(event);
  return events;
}

function finishEvents(state: ResponsesStreamState): IRStreamEvent[] {
  const events: IRStreamEvent[] = [];
  flushTools(state, events);
  events.push(finishEvent(state.sawTool ? "tool_calls" : "stop", state.usage));
  return events;
}

interface ChunkResult {
  events: IRStreamEvent[];
  done: boolean;
}

function processSseData(
  state: ResponsesStreamState,
  data: string,
  eventName: string | undefined,
): ChunkResult {
  const payload = parseJsonObject(data);
  if (payload === undefined) {
    return { events: [{ type: "error", error: invalidStreamError() }], done: true };
  }
  const name = getString(payload, "type") ?? eventName;
  return { events: processEvent(state, name, payload), done: state.terminal };
}

/**
 * Parse an OpenAI Responses API named-SSE stream into IR stream events. Stops
 * at `response.completed` / `response.incomplete` / `response.failed` / `error`
 * or EOF, and falls back to the final response object when no content events
 * arrived before completion.
 */
export async function* parseResponsesStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<IRStreamEvent, void, void> {
  const state = createStreamState();
  try {
    for await (const sse of parseSseStream(stream)) {
      const data = sse.data.trim();
      if (data.length === 0) continue;
      if (data === "[DONE]") break;
      const result = processSseData(state, data, sse.event);
      for (const event of result.events) yield event;
      if (result.done) return;
    }
  } catch (error) {
    yield { type: "error", error: streamReadError(error) };
    return;
  }
  if (!state.terminal) {
    for (const event of finishEvents(state)) yield event;
  }
}
