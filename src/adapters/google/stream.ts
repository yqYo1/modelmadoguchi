import { GatewayError } from "../../errors";
import { ensureToolCallId, stringifyToolArguments } from "../../ir/tool";
import type { IRFinishReason, IRStreamEvent, IRUsage } from "../../ir/types";
import type { ResolvedTarget } from "../../routing/types";
import { parseSseStream } from "../../server/sse";
import {
  getArray,
  getBoolean,
  getRecord,
  getString,
  isRecord,
  parseJsonObject,
} from "../../util/json";
import { firstCandidate, isPromptBlocked } from "./content";
import { googleErrorFromJson } from "./error";
import { mapGoogleFinishReason } from "./finish";
import { applyGoogleUsage, parseGoogleUsage } from "./usage";

interface GoogleStreamState {
  started: boolean;
  usage: IRUsage | undefined;
  finishReason: string | undefined;
  blocked: boolean;
  sawToolCalls: boolean;
  nextToolIndex: number;
  model: string;
}

function createState(target: ResolvedTarget): GoogleStreamState {
  return {
    started: false,
    usage: undefined,
    finishReason: undefined,
    blocked: false,
    sawToolCalls: false,
    nextToolIndex: 0,
    model: target.model,
  };
}

function invalidStreamError(): GatewayError {
  return new GatewayError({
    status: 502,
    message: "[google] Invalid JSON in upstream stream",
    type: "server_error",
    code: "upstream_invalid_stream",
  });
}

function streamReadError(error: unknown): GatewayError {
  const detail = error instanceof Error ? error.message : "stream interrupted";
  return new GatewayError({
    status: 502,
    message: `[google] Upstream stream failed: ${detail}`,
    type: "server_error",
    code: "upstream_stream_error",
    cause: error,
  });
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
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

function ensureStart(state: GoogleStreamState, payload: Record<string, unknown>): IRStreamEvent[] {
  if (state.started) return [];
  state.started = true;
  const model = nonEmpty(getString(payload, "modelVersion")) ?? state.model;
  return [
    startEvent(nonEmpty(getString(payload, "responseId")), model.length > 0 ? model : undefined),
  ];
}

function functionCallEvents(
  call: Record<string, unknown>,
  state: GoogleStreamState,
): IRStreamEvent[] {
  const index = state.nextToolIndex;
  state.nextToolIndex += 1;
  state.sawToolCalls = true;
  return [
    {
      type: "tool_call_start",
      index,
      id: ensureToolCallId(getString(call, "id")),
      name: getString(call, "name") ?? "",
    },
    {
      type: "tool_call_delta",
      index,
      argumentsDelta: stringifyToolArguments(call.args),
    },
    { type: "tool_call_end", index },
  ];
}

function partEvents(part: Record<string, unknown>, state: GoogleStreamState): IRStreamEvent[] {
  const functionCall = getRecord(part, "functionCall");
  if (functionCall !== undefined) return functionCallEvents(functionCall, state);
  const text = getString(part, "text");
  if (text === undefined || text.length === 0) return [];
  if (getBoolean(part, "thought") === true) return [{ type: "reasoning_delta", text }];
  return [{ type: "text_delta", text }];
}

function candidateEvents(
  candidate: Record<string, unknown> | undefined,
  state: GoogleStreamState,
): IRStreamEvent[] {
  if (candidate === undefined) return [];
  const finishReason = getString(candidate, "finishReason");
  if (finishReason !== undefined && finishReason.length > 0) state.finishReason = finishReason;
  const content = getRecord(candidate, "content");
  if (content === undefined) return [];
  const parts = getArray(content, "parts") ?? [];
  const events: IRStreamEvent[] = [];
  for (const raw of parts) {
    if (!isRecord(raw)) continue;
    events.push(...partEvents(raw, state));
  }
  return events;
}

function handleChunk(payload: Record<string, unknown>, state: GoogleStreamState): IRStreamEvent[] {
  const events = ensureStart(state, payload);
  events.push(...candidateEvents(firstCandidate(payload), state));
  if (isPromptBlocked(payload)) state.blocked = true;
  const patch = parseGoogleUsage(getRecord(payload, "usageMetadata"));
  if (patch !== undefined) {
    state.usage = applyGoogleUsage(state.usage, patch);
    if (state.usage !== undefined) events.push({ type: "usage", usage: state.usage });
  }
  return events;
}

/**
 * Parse a Gemini `:streamGenerateContent?alt=sse` stream into IR stream events.
 * Each SSE `data:` frame is a full GenerateContentResponse; there are no event
 * names and no `[DONE]`. Emits `finish` at EOF using the last finishReason and
 * usage, or whether functionCall parts were seen.
 */
export async function* parseGoogleStream(
  stream: ReadableStream<Uint8Array>,
  target: ResolvedTarget,
): AsyncGenerator<IRStreamEvent, void, void> {
  const state = createState(target);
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
      if (isRecord(payload.error)) {
        yield { type: "error", error: googleErrorFromJson(payload) };
        return;
      }
      for (const event of handleChunk(payload, state)) yield event;
    }
  } catch (error) {
    yield { type: "error", error: streamReadError(error) };
    return;
  }
  yield finishEvent(
    mapGoogleFinishReason(state.finishReason, state.sawToolCalls, state.blocked),
    state.usage,
  );
}
