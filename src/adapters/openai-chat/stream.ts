import { GatewayError } from "../../errors";
import { ensureToolCallId } from "../../ir/tool";
import type { IRFinishReason, IRStreamEvent, IRUsage } from "../../ir/types";
import { parseSseStream } from "../../server/sse";
import {
  getArray,
  getNumber,
  getRecord,
  getString,
  isRecord,
  parseJsonObject,
} from "../../util/json";
import { openAIErrorMessage, parseOpenAIError } from "./errors";
import { mapChatFinishReason } from "./finish";
import { parseChatUsage } from "./usage";

interface ChatToolState {
  id: string | undefined;
  name: string;
  irIndex: number | undefined;
  pendingArgs: string;
}

interface ChatStreamState {
  started: boolean;
  finishReason: IRFinishReason | undefined;
  usage: IRUsage | undefined;
  nextToolIndex: number;
  tools: Map<number, ChatToolState>;
  sawToolCall: boolean;
}

function createStreamState(): ChatStreamState {
  return {
    started: false,
    finishReason: undefined,
    usage: undefined,
    nextToolIndex: 0,
    tools: new Map(),
    sawToolCall: false,
  };
}

function finishEvent(finishReason: IRFinishReason, usage: IRUsage | undefined): IRStreamEvent {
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

function deltaText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const texts: string[] = [];
  for (const part of value) {
    if (!isRecord(part)) continue;
    const text = getString(part, "text");
    if (text !== undefined) texts.push(text);
  }
  return texts.join("");
}

function ensureStart(
  state: ChatStreamState,
  payload: Record<string, unknown>,
  events: IRStreamEvent[],
): void {
  if (state.started) return;
  state.started = true;
  const id = getString(payload, "id");
  const model = getString(payload, "model");
  events.push({
    type: "start",
    ...(id !== undefined ? { id } : {}),
    ...(model !== undefined ? { model } : {}),
  });
}

function pickChunkChoice(choices: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(choices)) return undefined;
  let fallback: Record<string, unknown> | undefined;
  for (const raw of choices) {
    if (!isRecord(raw)) continue;
    if (getNumber(raw, "index") === 0) return raw;
    fallback ??= raw;
  }
  return fallback;
}

function getToolState(state: ChatStreamState, upstreamIndex: number): ChatToolState {
  const existing = state.tools.get(upstreamIndex);
  if (existing !== undefined) return existing;
  const tool: ChatToolState = { id: undefined, name: "", irIndex: undefined, pendingArgs: "" };
  state.tools.set(upstreamIndex, tool);
  return tool;
}

function pushToolArgs(tool: ChatToolState, fragment: string, events: IRStreamEvent[]): void {
  if (tool.irIndex === undefined) {
    tool.pendingArgs += fragment;
    return;
  }
  events.push({ type: "tool_call_delta", index: tool.irIndex, argumentsDelta: fragment });
}

function startToolCall(state: ChatStreamState, tool: ChatToolState, events: IRStreamEvent[]): void {
  const irIndex = state.nextToolIndex;
  state.nextToolIndex += 1;
  tool.irIndex = irIndex;
  state.sawToolCall = true;
  events.push({
    type: "tool_call_start",
    index: irIndex,
    id: ensureToolCallId(tool.id, "call_"),
    name: tool.name,
  });
  if (tool.pendingArgs.length > 0) {
    events.push({ type: "tool_call_delta", index: irIndex, argumentsDelta: tool.pendingArgs });
    tool.pendingArgs = "";
  }
}

function applyToolDelta(
  state: ChatStreamState,
  upstreamIndex: number,
  rawCall: Record<string, unknown>,
  events: IRStreamEvent[],
): void {
  const tool = getToolState(state, upstreamIndex);
  const id = getString(rawCall, "id");
  if (id !== undefined && id.length > 0) tool.id = id;
  const fn = getRecord(rawCall, "function");
  if (fn !== undefined) {
    const nameFragment = getString(fn, "name");
    if (nameFragment !== undefined && nameFragment.length > 0) tool.name += nameFragment;
    const argsFragment = getString(fn, "arguments");
    if (argsFragment !== undefined && argsFragment.length > 0) {
      pushToolArgs(tool, argsFragment, events);
    }
  }
  if (tool.irIndex === undefined && tool.name.length > 0) startToolCall(state, tool, events);
}

function appendToolDeltas(
  state: ChatStreamState,
  rawCalls: readonly unknown[],
  events: IRStreamEvent[],
): void {
  for (const [position, rawCall] of rawCalls.entries()) {
    if (!isRecord(rawCall)) continue;
    const upstreamIndex = getNumber(rawCall, "index") ?? position;
    applyToolDelta(state, upstreamIndex, rawCall, events);
  }
}

function appendDeltaEvents(
  state: ChatStreamState,
  delta: Record<string, unknown>,
  events: IRStreamEvent[],
): void {
  const reasoning = getString(delta, "reasoning_content") ?? getString(delta, "reasoning");
  if (reasoning !== undefined && reasoning.length > 0) {
    events.push({ type: "reasoning_delta", text: reasoning });
  }
  const text = deltaText(delta.content);
  if (text.length > 0) events.push({ type: "text_delta", text });
  const refusal = getString(delta, "refusal");
  if (refusal !== undefined && refusal.length > 0) {
    events.push({ type: "text_delta", text: refusal });
  }
  const toolCalls = getArray(delta, "tool_calls");
  if (toolCalls !== undefined) appendToolDeltas(state, toolCalls, events);
}

function processChunk(state: ChatStreamState, payload: Record<string, unknown>): IRStreamEvent[] {
  const events: IRStreamEvent[] = [];
  if (payload.error !== undefined && payload.error !== null) {
    events.push({ type: "error", error: parseOpenAIError(502, payload, "") });
    return events;
  }
  ensureStart(state, payload, events);
  const usage = parseChatUsage(payload.usage);
  if (usage !== undefined) {
    state.usage = usage;
    events.push({ type: "usage", usage });
  }
  const choice = pickChunkChoice(payload.choices);
  if (choice === undefined) return events;
  const delta = getRecord(choice, "delta");
  if (delta !== undefined) appendDeltaEvents(state, delta, events);
  const finishReason = getString(choice, "finish_reason");
  if (finishReason !== undefined && finishReason.length > 0) {
    state.finishReason = mapChatFinishReason(finishReason, state.sawToolCall);
  }
  return events;
}

function shouldStartTool(tool: ChatToolState): boolean {
  return tool.name.length > 0 || tool.id !== undefined || tool.pendingArgs.length > 0;
}

function finishEvents(state: ChatStreamState): IRStreamEvent[] {
  const events: IRStreamEvent[] = [];
  const entries = [...state.tools.entries()].sort((a, b) => a[0] - b[0]);
  for (const [, tool] of entries) {
    if (tool.irIndex === undefined && shouldStartTool(tool)) startToolCall(state, tool, events);
  }
  const started: { irIndex: number }[] = [];
  for (const [, tool] of entries) {
    if (tool.irIndex !== undefined) started.push({ irIndex: tool.irIndex });
  }
  started.sort((a, b) => a.irIndex - b.irIndex);
  for (const entry of started) events.push({ type: "tool_call_end", index: entry.irIndex });
  const finishReason = state.finishReason ?? (state.sawToolCall ? "tool_calls" : "stop");
  events.push(finishEvent(finishReason, state.usage));
  return events;
}

/**
 * Parse an OpenAI Chat Completions SSE stream into IR stream events. Emits
 * `finish` at `[DONE]` (or EOF) with the latest finish reason and usage.
 */
export async function* parseChatStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<IRStreamEvent, void, void> {
  const state = createStreamState();
  try {
    for await (const sse of parseSseStream(stream)) {
      const data = sse.data.trim();
      if (data.length === 0) continue;
      if (data === "[DONE]") break;
      const payload = parseJsonObject(data);
      if (payload === undefined) {
        yield { type: "error", error: invalidStreamError() };
        return;
      }
      for (const event of processChunk(state, payload)) {
        yield event;
        if (event.type === "error") return;
      }
    }
  } catch (error) {
    yield { type: "error", error: streamReadError(error) };
    return;
  }
  for (const event of finishEvents(state)) yield event;
}
