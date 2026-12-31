import type { GatewayError } from "../../errors";
import { toGatewayError } from "../../errors";
import { toResponsesStatus } from "../../ir/finish";
import type { IRStreamEvent, IRUsage } from "../../ir/types";
import { mergeUsage } from "../../ir/usage";
import { formatSseData } from "../../server/sse";
import { newId } from "../../util/id";
import {
  buildResponsesEnvelope,
  createFunctionCallOutputItem,
  createMessageOutputItem,
  createReasoningOutputItem,
  type ResponsesContext,
} from "./response";

export interface ResponsesStreamOptions {
  id: string;
  createdAt: number;
  model: string;
  previousResponseId?: string;
}

type FinishEvent = Extract<IRStreamEvent, { type: "finish" }>;

interface BaseItemState {
  id: string;
  outputIndex: number;
  done: boolean;
}

interface ReasoningItemState extends BaseItemState {
  kind: "reasoning";
  text: string;
}

interface MessageItemState extends BaseItemState {
  kind: "message";
  text: string;
}

interface FunctionCallItemState extends BaseItemState {
  kind: "function_call";
  callId: string;
  name: string;
  arguments: string;
}

type ItemState = ReasoningItemState | MessageItemState | FunctionCallItemState;

interface StreamState {
  controller: ReadableStreamDefaultController<Uint8Array>;
  encoder: TextEncoder;
  context: ResponsesContext;
  order: ItemState[];
  tools: Map<number, FunctionCallItemState>;
  reasoning: ReasoningItemState | undefined;
  message: MessageItemState | undefined;
  usage: IRUsage | undefined;
  sequence: number;
  closed: boolean;
}

function createStreamState(
  controller: ReadableStreamDefaultController<Uint8Array>,
  options: ResponsesStreamOptions,
): StreamState {
  return {
    controller,
    encoder: new TextEncoder(),
    context: options,
    order: [],
    tools: new Map<number, FunctionCallItemState>(),
    reasoning: undefined,
    message: undefined,
    usage: undefined,
    sequence: 0,
    closed: false,
  };
}

function emit(state: StreamState, type: string, payload: Record<string, unknown>): void {
  if (state.closed) return;
  const body: Record<string, unknown> = { ...payload, type, sequence_number: state.sequence };
  state.sequence += 1;
  const frame = formatSseData(JSON.stringify(body), type);
  try {
    state.controller.enqueue(state.encoder.encode(frame));
  } catch {
    state.closed = true;
  }
}

function closeStream(state: StreamState): void {
  if (state.closed) return;
  state.closed = true;
  if (state.controller.desiredSize === null) return;
  state.controller.close();
}

function buildInProgressResponse(
  context: ResponsesContext,
  output: Record<string, unknown>[],
): Record<string, unknown> {
  const response: Record<string, unknown> = {
    id: context.id,
    object: "response",
    created_at: context.createdAt,
    status: "in_progress",
    error: null,
    incomplete_details: null,
    instructions: null,
    model: context.model,
    output,
    usage: null,
  };
  if (context.previousResponseId !== undefined) {
    response.previous_response_id = context.previousResponseId;
  }
  return response;
}

function inProgressItem(item: ItemState): Record<string, unknown> {
  switch (item.kind) {
    case "reasoning":
      return { id: item.id, type: "reasoning", summary: [] };
    case "message":
      return {
        id: item.id,
        type: "message",
        status: "in_progress",
        role: "assistant",
        content: [],
      };
    case "function_call":
      return {
        id: item.id,
        type: "function_call",
        call_id: item.callId,
        name: item.name,
        arguments: "",
        status: "in_progress",
      };
  }
}

function finalItem(item: ItemState): Record<string, unknown> {
  switch (item.kind) {
    case "reasoning":
      return createReasoningOutputItem(item.id, item.text);
    case "message":
      return createMessageOutputItem(item.id, item.text);
    case "function_call":
      return createFunctionCallOutputItem(item.id, item.callId, item.name, item.arguments);
  }
}

function startReasoningItem(state: StreamState): ReasoningItemState {
  const item: ReasoningItemState = {
    kind: "reasoning",
    id: newId("rs_"),
    outputIndex: state.order.length,
    text: "",
    done: false,
  };
  state.reasoning = item;
  state.order.push(item);
  emit(state, "response.output_item.added", {
    output_index: item.outputIndex,
    item: inProgressItem(item),
  });
  emit(state, "response.reasoning_summary_part.added", {
    item_id: item.id,
    output_index: item.outputIndex,
    summary_index: 0,
    part: { type: "summary_text", text: "" },
  });
  return item;
}

function handleReasoningDelta(state: StreamState, text: string): void {
  const item = state.reasoning ?? startReasoningItem(state);
  item.text += text;
  emit(state, "response.reasoning_summary_text.delta", {
    item_id: item.id,
    output_index: item.outputIndex,
    summary_index: 0,
    delta: text,
  });
}

function startMessageItem(state: StreamState): MessageItemState {
  const item: MessageItemState = {
    kind: "message",
    id: newId("msg_"),
    outputIndex: state.order.length,
    text: "",
    done: false,
  };
  state.message = item;
  state.order.push(item);
  emit(state, "response.output_item.added", {
    output_index: item.outputIndex,
    item: inProgressItem(item),
  });
  emit(state, "response.content_part.added", {
    item_id: item.id,
    output_index: item.outputIndex,
    content_index: 0,
    part: { type: "output_text", text: "", annotations: [], logprobs: [] },
  });
  return item;
}

function handleTextDelta(state: StreamState, text: string): void {
  const item = state.message ?? startMessageItem(state);
  item.text += text;
  emit(state, "response.output_text.delta", {
    item_id: item.id,
    output_index: item.outputIndex,
    content_index: 0,
    delta: text,
    logprobs: [],
  });
}

function handleToolCallStart(
  state: StreamState,
  index: number,
  callId: string,
  name: string,
): void {
  if (state.tools.has(index)) return;
  const item: FunctionCallItemState = {
    kind: "function_call",
    id: newId("fc_"),
    outputIndex: state.order.length,
    callId,
    name,
    arguments: "",
    done: false,
  };
  state.tools.set(index, item);
  state.order.push(item);
  emit(state, "response.output_item.added", {
    output_index: item.outputIndex,
    item: inProgressItem(item),
  });
}

function handleToolCallDelta(state: StreamState, index: number, delta: string): void {
  const item = state.tools.get(index);
  if (item === undefined) return;
  item.arguments += delta;
  emit(state, "response.function_call_arguments.delta", {
    item_id: item.id,
    output_index: item.outputIndex,
    delta,
  });
}

function finalizeReasoningItem(state: StreamState, item: ReasoningItemState): void {
  emit(state, "response.reasoning_summary_text.done", {
    item_id: item.id,
    output_index: item.outputIndex,
    summary_index: 0,
    text: item.text,
  });
  emit(state, "response.reasoning_summary_part.done", {
    item_id: item.id,
    output_index: item.outputIndex,
    summary_index: 0,
    part: { type: "summary_text", text: item.text },
  });
  emit(state, "response.output_item.done", {
    output_index: item.outputIndex,
    item: finalItem(item),
  });
}

function finalizeMessageItem(state: StreamState, item: MessageItemState): void {
  emit(state, "response.output_text.done", {
    item_id: item.id,
    output_index: item.outputIndex,
    content_index: 0,
    text: item.text,
    logprobs: [],
  });
  emit(state, "response.content_part.done", {
    item_id: item.id,
    output_index: item.outputIndex,
    content_index: 0,
    part: { type: "output_text", text: item.text, annotations: [], logprobs: [] },
  });
  emit(state, "response.output_item.done", {
    output_index: item.outputIndex,
    item: finalItem(item),
  });
}

function finalizeFunctionCallItem(state: StreamState, item: FunctionCallItemState): void {
  emit(state, "response.function_call_arguments.done", {
    item_id: item.id,
    output_index: item.outputIndex,
    arguments: item.arguments,
  });
  emit(state, "response.output_item.done", {
    output_index: item.outputIndex,
    item: finalItem(item),
  });
}

function finalizeItem(state: StreamState, item: ItemState): void {
  if (item.done) return;
  item.done = true;
  if (item.kind === "reasoning") finalizeReasoningItem(state, item);
  else if (item.kind === "message") finalizeMessageItem(state, item);
  else finalizeFunctionCallItem(state, item);
}

function handleToolCallEnd(state: StreamState, index: number): void {
  const item = state.tools.get(index);
  if (item !== undefined) finalizeItem(state, item);
}

function emitErrorEvent(state: StreamState, error: GatewayError): void {
  emit(state, "error", { code: error.code, message: error.message, param: error.param });
}

function emitStreamEndedError(state: StreamState): void {
  emit(state, "error", {
    code: "stream_incomplete",
    message: "Upstream stream ended without a terminal event",
    param: null,
  });
}

function handleFinish(state: StreamState, event: FinishEvent): void {
  state.usage = mergeUsage(state.usage, event.usage);
  for (const item of state.order) finalizeItem(state, item);
  const output = state.order.map((item) => finalItem(item));
  const response = buildResponsesEnvelope(state.context, output, event.finishReason, state.usage);
  const status = toResponsesStatus(event.finishReason).status;
  const eventType = status === "completed" ? "response.completed" : "response.incomplete";
  emit(state, eventType, { response });
  closeStream(state);
}

function handleEvent(state: StreamState, event: IRStreamEvent): void {
  switch (event.type) {
    case "start":
      return;
    case "reasoning_delta":
      handleReasoningDelta(state, event.text);
      return;
    case "text_delta":
      handleTextDelta(state, event.text);
      return;
    case "tool_call_start":
      handleToolCallStart(state, event.index, event.id, event.name);
      return;
    case "tool_call_delta":
      handleToolCallDelta(state, event.index, event.argumentsDelta);
      return;
    case "tool_call_end":
      handleToolCallEnd(state, event.index);
      return;
    case "usage":
      state.usage = mergeUsage(state.usage, event.usage);
      return;
    case "finish":
      handleFinish(state, event);
      return;
    case "error":
      emitErrorEvent(state, event.error);
      closeStream(state);
      return;
  }
}

function emitCreated(state: StreamState): void {
  const response = buildInProgressResponse(state.context, []);
  emit(state, "response.created", { response });
  emit(state, "response.in_progress", { response });
}

async function runStream(events: AsyncIterable<IRStreamEvent>, state: StreamState): Promise<void> {
  emitCreated(state);
  try {
    for await (const event of events) {
      if (state.closed) break;
      handleEvent(state, event);
      if (state.closed) break;
    }
    if (!state.closed) {
      emitStreamEndedError(state);
      closeStream(state);
    }
  } catch (error) {
    if (!state.closed) {
      emitErrorEvent(state, toGatewayError(error));
      closeStream(state);
    }
  }
}

/**
 * Write IR stream events as named Responses SSE events. Item ids are assigned
 * once and reused in every event and in the final `response.completed` /
 * `response.incomplete` payload. No `[DONE]` marker is emitted.
 */
export function createResponsesStream(
  events: AsyncIterable<IRStreamEvent>,
  options: ResponsesStreamOptions,
): ReadableStream<Uint8Array> {
  let state: StreamState | undefined;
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
