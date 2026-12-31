import { describe, expect, test } from "bun:test";
import {
  createResponsesStream,
  type ResponsesStreamOptions,
} from "../src/downstream/responses/stream";
import { GatewayError } from "../src/errors";
import type { IRStreamEvent } from "../src/ir/types";
import { parseSseStream } from "../src/server/sse";
import { isRecord, parseJsonObject } from "../src/util/json";
import { collectEvents, iterateEvents } from "./helpers/streams";

const OPTIONS: ResponsesStreamOptions = {
  id: "resp_1",
  createdAt: 1700000000,
  model: "test-model",
};

interface NamedFrame {
  event: string | undefined;
  payload: Record<string, unknown>;
}

async function collectFrames(
  iterable: AsyncIterable<IRStreamEvent>,
  options: ResponsesStreamOptions = OPTIONS,
): Promise<NamedFrame[]> {
  const stream = createResponsesStream(iterable, options);
  const sseEvents = await collectEvents(parseSseStream(stream));
  return sseEvents.map((sseEvent) => {
    const payload = parseJsonObject(sseEvent.data);
    if (payload === undefined) throw new Error(`SSE frame is not JSON: ${sseEvent.data}`);
    return { event: sseEvent.event, payload };
  });
}

function run(
  events: readonly IRStreamEvent[],
  options: ResponsesStreamOptions = OPTIONS,
): Promise<NamedFrame[]> {
  return collectFrames(iterateEvents(events), options);
}

function typeOf(frame: NamedFrame): string {
  const type = frame.payload.type;
  return typeof type === "string" ? type : "";
}

function frameOf(frames: readonly NamedFrame[], type: string): NamedFrame {
  const found = frames.find((frame) => typeOf(frame) === type);
  if (found === undefined) throw new Error(`missing ${type} event`);
  return found;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected an object");
  return value;
}

function expectSequence(frames: readonly NamedFrame[]): void {
  for (const [index, frame] of frames.entries()) {
    expect(frame.payload.sequence_number).toBe(index);
  }
}

function textFrames(): Promise<NamedFrame[]> {
  return run([
    { type: "text_delta", text: "Hi" },
    { type: "text_delta", text: "!" },
    {
      type: "finish",
      finishReason: "stop",
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cachedInputTokens: 2,
        cacheWriteTokens: 1,
        reasoningTokens: 3,
      },
    },
  ]);
}

const MESSAGE_ITEM = {
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text: "Hi!", annotations: [], logprobs: [] }],
};

describe("createResponsesStream text event order", () => {
  test("emits named events in order with monotonic sequence numbers", async () => {
    const frames = await textFrames();
    const types = frames.map(typeOf);
    expect(types).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.output_text.delta",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(frames.map((frame) => frame.event)).toEqual(types);
    expectSequence(frames);
  });

  test("starts with in-progress created and in_progress responses", async () => {
    const frames = await textFrames();
    const inProgress = {
      id: "resp_1",
      object: "response",
      created_at: 1700000000,
      status: "in_progress",
      error: null,
      incomplete_details: null,
      instructions: null,
      model: "test-model",
      output: [],
      usage: null,
    };
    expect(frameOf(frames, "response.created").payload.response).toEqual(inProgress);
    expect(frameOf(frames, "response.in_progress").payload.response).toEqual(inProgress);
  });
});

describe("createResponsesStream message item events", () => {
  test("emits item, content part and text events with stable ids", async () => {
    const frames = await textFrames();
    const itemId = recordOf(frameOf(frames, "response.output_item.added").payload.item).id;
    expect(itemId).toMatch(/^msg_/);
    expect(frameOf(frames, "response.output_item.added").payload).toEqual({
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
    });
    expect(frameOf(frames, "response.content_part.added").payload).toEqual({
      type: "response.content_part.added",
      sequence_number: 3,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [], logprobs: [] },
    });
    const deltas = frames.filter((frame) => typeOf(frame) === "response.output_text.delta");
    expect(deltas.map((frame) => frame.payload.delta)).toEqual(["Hi", "!"]);
    expect(deltas[0]?.payload).toEqual({
      type: "response.output_text.delta",
      sequence_number: 4,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta: "Hi",
      logprobs: [],
    });
    expect(frameOf(frames, "response.output_text.done").payload).toEqual({
      type: "response.output_text.done",
      sequence_number: 6,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      text: "Hi!",
      logprobs: [],
    });
    expect(frameOf(frames, "response.content_part.done").payload).toEqual({
      type: "response.content_part.done",
      sequence_number: 7,
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "Hi!", annotations: [], logprobs: [] },
    });
    expect(frameOf(frames, "response.output_item.done").payload).toEqual({
      type: "response.output_item.done",
      sequence_number: 8,
      output_index: 0,
      item: { id: itemId, ...MESSAGE_ITEM },
    });
  });
});

describe("createResponsesStream completed response", () => {
  test("emits response.completed with the same output item and mapped usage", async () => {
    const frames = await textFrames();
    const itemId = recordOf(frameOf(frames, "response.output_item.added").payload.item).id;
    expect(frameOf(frames, "response.completed").payload).toEqual({
      type: "response.completed",
      sequence_number: 9,
      response: {
        id: "resp_1",
        object: "response",
        created_at: 1700000000,
        status: "completed",
        error: null,
        incomplete_details: null,
        instructions: null,
        model: "test-model",
        output: [{ id: itemId, ...MESSAGE_ITEM }],
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 3 },
          total_tokens: 15,
        },
      },
    });
  });

  test("merges usage events into the completed response", async () => {
    const frames = await run([
      { type: "usage", usage: { inputTokens: 10, outputTokens: 1 } },
      { type: "text_delta", text: "x" },
      { type: "finish", finishReason: "stop", usage: { outputTokens: 2, totalTokens: 12 } },
    ]);
    const response = recordOf(frameOf(frames, "response.completed").payload.response);
    expect(response.usage).toEqual({
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 12,
    });
  });

  test("includes previous_response_id when provided", async () => {
    const frames = await run(
      [
        { type: "text_delta", text: "x" },
        { type: "finish", finishReason: "stop" },
      ],
      {
        ...OPTIONS,
        previousResponseId: "resp_prev",
      },
    );
    expect(
      recordOf(frameOf(frames, "response.created").payload.response).previous_response_id,
    ).toBe("resp_prev");
    expect(
      recordOf(frameOf(frames, "response.completed").payload.response).previous_response_id,
    ).toBe("resp_prev");
  });
});

const REASONING_EVENTS: readonly IRStreamEvent[] = [
  { type: "reasoning_delta", text: "think" },
  { type: "reasoning_delta", text: "ing" },
  { type: "text_delta", text: "answer" },
  { type: "finish", finishReason: "stop" },
];

function addedItems(frames: readonly NamedFrame[]): Record<string, unknown>[] {
  return frames
    .filter((frame) => typeOf(frame) === "response.output_item.added")
    .map((frame) => recordOf(frame.payload.item));
}

describe("createResponsesStream reasoning events", () => {
  test("emits reasoning and message lifecycle events in order", async () => {
    const frames = await run(REASONING_EVENTS);
    expect(frames.map(typeOf)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.delta",
      "response.output_item.added",
      "response.content_part.added",
      "response.output_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
      "response.output_text.done",
      "response.content_part.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expectSequence(frames);
    const items = addedItems(frames);
    const reasoningId = items[0]?.id;
    const messageId = items[1]?.id;
    expect(reasoningId).toMatch(/^rs_/);
    expect(messageId).toMatch(/^msg_/);
    expect(items[0]).toEqual({ id: reasoningId, type: "reasoning", summary: [] });
    expect(items[1]).toEqual({
      id: messageId,
      type: "message",
      status: "in_progress",
      role: "assistant",
      content: [],
    });
    expect(frameOf(frames, "response.reasoning_summary_part.added").payload).toEqual({
      type: "response.reasoning_summary_part.added",
      sequence_number: 3,
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
      part: { type: "summary_text", text: "" },
    });
  });
});

describe("createResponsesStream reasoning finalization", () => {
  test("streams reasoning deltas and finalizes items in output order", async () => {
    const frames = await run(REASONING_EVENTS);
    const items = addedItems(frames);
    const reasoningId = items[0]?.id;
    const messageId = items[1]?.id;
    const deltas = frames.filter(
      (frame) => typeOf(frame) === "response.reasoning_summary_text.delta",
    );
    expect(deltas.map((frame) => frame.payload.delta)).toEqual(["think", "ing"]);
    expect(deltas[0]?.payload).toEqual({
      type: "response.reasoning_summary_text.delta",
      sequence_number: 4,
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
      delta: "think",
    });
    expect(frameOf(frames, "response.reasoning_summary_text.done").payload).toEqual({
      type: "response.reasoning_summary_text.done",
      sequence_number: 9,
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
      text: "thinking",
    });
    expect(frameOf(frames, "response.reasoning_summary_part.done").payload).toEqual({
      type: "response.reasoning_summary_part.done",
      sequence_number: 10,
      item_id: reasoningId,
      output_index: 0,
      summary_index: 0,
      part: { type: "summary_text", text: "thinking" },
    });
    const completed = recordOf(frameOf(frames, "response.completed").payload.response);
    expect(completed.output).toEqual([
      {
        id: reasoningId,
        type: "reasoning",
        summary: [{ type: "summary_text", text: "thinking" }],
        status: "completed",
      },
      {
        id: messageId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "answer", annotations: [], logprobs: [] }],
      },
    ]);
  });
});

describe("createResponsesStream tool call events", () => {
  test("emits function call lifecycle events", async () => {
    const frames = await run([
      { type: "tool_call_start", index: 0, id: "call_1", name: "get_weather" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"city":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"Tokyo"}' },
      { type: "tool_call_end", index: 0 },
      { type: "finish", finishReason: "tool_calls" },
    ]);
    expect(frames.map(typeOf)).toEqual([
      "response.created",
      "response.in_progress",
      "response.output_item.added",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.delta",
      "response.function_call_arguments.done",
      "response.output_item.done",
      "response.completed",
    ]);
    expectSequence(frames);
    const itemId = recordOf(frameOf(frames, "response.output_item.added").payload.item).id;
    expect(itemId).toMatch(/^fc_/);
    expect(frameOf(frames, "response.output_item.added").payload).toEqual({
      type: "response.output_item.added",
      sequence_number: 2,
      output_index: 0,
      item: {
        id: itemId,
        type: "function_call",
        call_id: "call_1",
        name: "get_weather",
        arguments: "",
        status: "in_progress",
      },
    });
    const deltas = frames.filter(
      (frame) => typeOf(frame) === "response.function_call_arguments.delta",
    );
    expect(deltas.map((frame) => frame.payload.delta)).toEqual(['{"city":', '"Tokyo"}']);
    expect(deltas[0]?.payload).toEqual({
      type: "response.function_call_arguments.delta",
      sequence_number: 3,
      item_id: itemId,
      output_index: 0,
      delta: '{"city":',
    });
    const finalItem = {
      id: itemId,
      type: "function_call",
      call_id: "call_1",
      name: "get_weather",
      arguments: '{"city":"Tokyo"}',
      status: "completed",
    };
    expect(frameOf(frames, "response.function_call_arguments.done").payload).toEqual({
      type: "response.function_call_arguments.done",
      sequence_number: 5,
      item_id: itemId,
      output_index: 0,
      arguments: '{"city":"Tokyo"}',
    });
    expect(frameOf(frames, "response.output_item.done").payload).toEqual({
      type: "response.output_item.done",
      sequence_number: 6,
      output_index: 0,
      item: finalItem,
    });
    const completed = recordOf(frameOf(frames, "response.completed").payload.response);
    expect(completed.output).toEqual([finalItem]);
  });
});

describe("createResponsesStream incomplete responses", () => {
  test("maps length to response.incomplete max_output_tokens", async () => {
    const frames = await run([
      { type: "text_delta", text: "x" },
      { type: "finish", finishReason: "length" },
    ]);
    expect(frames.map(typeOf).at(-1)).toBe("response.incomplete");
    expect(frames.map(typeOf)).not.toContain("response.completed");
    const response = recordOf(frameOf(frames, "response.incomplete").payload.response);
    expect(response.status).toBe("incomplete");
    expect(response.incomplete_details).toEqual({ reason: "max_output_tokens" });
  });

  test("maps content_filter to response.incomplete content_filter", async () => {
    const frames = await run([
      { type: "text_delta", text: "x" },
      { type: "finish", finishReason: "content_filter" },
    ]);
    const response = recordOf(frameOf(frames, "response.incomplete").payload.response);
    expect(response.status).toBe("incomplete");
    expect(response.incomplete_details).toEqual({ reason: "content_filter" });
  });
});

describe("createResponsesStream errors", () => {
  test("emits an error event and closes without completed on IR errors", async () => {
    const error = new GatewayError({
      status: 429,
      message: "slow down",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    });
    const frames = await run([{ type: "error", error }]);
    expect(frames.map(typeOf)).toEqual(["response.created", "response.in_progress", "error"]);
    expect(frames.map((frame) => frame.event)).toEqual([
      "response.created",
      "response.in_progress",
      "error",
    ]);
    expect(frames.at(-1)?.payload).toEqual({
      type: "error",
      sequence_number: 2,
      code: "rate_limit_exceeded",
      message: "slow down",
      param: null,
    });
  });

  test("emits an error event when the stream ends without a terminal event", async () => {
    const frames = await run([{ type: "text_delta", text: "hi" }]);
    expect(frames.map(typeOf).at(-1)).toBe("error");
    expect(frames.map(typeOf)).not.toContain("response.completed");
    expect(frames.at(-1)?.payload).toEqual({
      type: "error",
      sequence_number: 5,
      code: "stream_incomplete",
      message: "Upstream stream ended without a terminal event",
      param: null,
    });
  });

  test("emits an error event when the iterator throws", async () => {
    async function* failingEvents(): AsyncGenerator<IRStreamEvent, void, void> {
      yield { type: "text_delta", text: "partial" };
      throw new Error("upstream exploded");
    }
    const frames = await collectFrames(failingEvents());
    expect(frames.map(typeOf).at(-1)).toBe("error");
    expect(frames.map(typeOf)).not.toContain("response.completed");
    expect(frames.at(-1)?.payload).toEqual({
      type: "error",
      sequence_number: 5,
      code: null,
      message: "upstream exploded",
      param: null,
    });
  });

  test("emits only created, in_progress and error for an empty event stream", async () => {
    const frames = await run([]);
    expect(frames.map(typeOf)).toEqual(["response.created", "response.in_progress", "error"]);
    expectSequence(frames);
  });
});
