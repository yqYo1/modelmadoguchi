import { describe, expect, test } from "bun:test";
import { createChatStream, type ChatStreamOptions } from "../src/downstream/chat/stream";
import { GatewayError } from "../src/errors";
import type { IRStreamEvent } from "../src/ir/types";
import { parseSseStream } from "../src/server/sse";
import { isRecord, parseJsonObject } from "../src/util/json";
import { collectEvents, iterateEvents } from "./helpers/streams";

const OPTIONS: ChatStreamOptions = {
  id: "chatcmpl-1",
  created: 1700000000,
  model: "test-model",
  includeUsage: false,
};

function chunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(usage: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "test-model",
    choices: [],
    usage,
  };
}

async function framesOf(
  iterable: AsyncIterable<IRStreamEvent>,
  includeUsage = false,
): Promise<string[]> {
  const stream = createChatStream(iterable, { ...OPTIONS, includeUsage });
  const events = await collectEvents(parseSseStream(stream));
  return events.map((event) => event.data);
}

function runEvents(events: readonly IRStreamEvent[], includeUsage = false): Promise<string[]> {
  return framesOf(iterateEvents(events), includeUsage);
}

function parseChunks(frames: readonly string[]): Record<string, unknown>[] {
  const chunks: Record<string, unknown>[] = [];
  for (const frame of frames) {
    if (frame === "[DONE]") continue;
    const parsed = parseJsonObject(frame);
    if (parsed === undefined) throw new Error(`SSE frame is not a JSON object: ${frame}`);
    chunks.push(parsed);
  }
  return chunks;
}

function toolCallDeltas(chunks: readonly Record<string, unknown>[], index: number): unknown {
  const chunk = chunks[index];
  if (chunk === undefined) throw new Error(`missing chunk ${index}`);
  const choices = chunk.choices;
  if (!Array.isArray(choices)) throw new Error(`chunk ${index} has no choices`);
  const choice = choices[0];
  if (!isRecord(choice)) throw new Error(`chunk ${index} has no choice`);
  const delta = choice.delta;
  if (!isRecord(delta)) throw new Error(`chunk ${index} has no delta`);
  return delta.tool_calls;
}

describe("createChatStream text and usage", () => {
  test("streams role, text deltas, finish and [DONE]", async () => {
    const frames = await runEvents([
      { type: "start", id: "up-1", model: "up-model" },
      { type: "text_delta", text: "Hello" },
      { type: "text_delta", text: " world" },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(frames.at(-1)).toBe("[DONE]");
    expect(parseChunks(frames)).toEqual([
      chunk({ role: "assistant" }),
      chunk({ content: "Hello" }),
      chunk({ content: " world" }),
      chunk({}, "stop"),
    ]);
  });

  test("emits a usage chunk only when includeUsage is set and usage exists", async () => {
    const events: IRStreamEvent[] = [
      { type: "usage", usage: { inputTokens: 10, outputTokens: 1 } },
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop", usage: { outputTokens: 5, totalTokens: 15 } },
    ];
    const withUsage = parseChunks(await runEvents(events, true));
    expect(withUsage.at(-1)).toEqual(
      usageChunk({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }),
    );
    const withoutUsage = parseChunks(await runEvents(events, false));
    expect(JSON.stringify(withoutUsage)).not.toContain("prompt_tokens");
    const noUsageEvents: IRStreamEvent[] = [
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop" },
    ];
    expect(parseChunks(await runEvents(noUsageEvents, true))).toHaveLength(3);
  });

  test("streams reasoning_content deltas", async () => {
    const frames = await runEvents([
      { type: "reasoning_delta", text: "think " },
      { type: "reasoning_delta", text: "more" },
      { type: "text_delta", text: "answer" },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(parseChunks(frames)).toEqual([
      chunk({ role: "assistant" }),
      chunk({ reasoning_content: "think " }),
      chunk({ reasoning_content: "more" }),
      chunk({ content: "answer" }),
      chunk({}, "stop"),
    ]);
  });
});

describe("createChatStream tool calls and finish reasons", () => {
  test("streams tool call starts and argument deltas", async () => {
    const frames = await runEvents([
      { type: "tool_call_start", index: 0, id: "call_1", name: "get_weather" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"city":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"Tokyo"}' },
      { type: "finish", finishReason: "stop" },
    ]);
    const chunks = parseChunks(frames);
    expect(chunks).toEqual([
      chunk({ role: "assistant" }),
      chunk({
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: "" },
          },
        ],
      }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }] }),
      chunk({}, "tool_calls"),
    ]);
    expect(toolCallDeltas(chunks, 1)).toEqual([
      {
        index: 0,
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: "" },
      },
    ]);
  });

  test("maps length and content_filter finish reasons", async () => {
    const length = parseChunks(
      await runEvents([
        { type: "text_delta", text: "x" },
        { type: "finish", finishReason: "length" },
      ]),
    );
    expect(length.at(-1)).toEqual(chunk({}, "length"));
    const filtered = parseChunks(
      await runEvents([
        { type: "text_delta", text: "x" },
        { type: "finish", finishReason: "content_filter" },
      ]),
    );
    expect(filtered.at(-1)).toEqual(chunk({}, "content_filter"));
  });
});

describe("createChatStream errors", () => {
  test("emits an error frame and closes without [DONE] on error events", async () => {
    const error = new GatewayError({
      status: 429,
      message: "slow down",
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    });
    const frames = await runEvents([{ type: "error", error }]);
    expect(frames).toHaveLength(1);
    expect(frames[0]).not.toBe("[DONE]");
    expect(parseChunks(frames)).toEqual([
      {
        error: {
          message: "slow down",
          type: "rate_limit_error",
          param: null,
          code: "rate_limit_exceeded",
        },
      },
    ]);
  });

  test("emits an error frame after partial content", async () => {
    const frames = await runEvents([
      { type: "text_delta", text: "partial" },
      { type: "error", error: new GatewayError({ status: 500, message: "boom" }) },
    ]);
    expect(frames).not.toContain("[DONE]");
    const chunks = parseChunks(frames);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toEqual(chunk({ role: "assistant" }));
    expect(chunks[1]).toEqual(chunk({ content: "partial" }));
    expect(chunks[2]).toEqual({
      error: { message: "boom", type: "server_error", param: null, code: null },
    });
  });

  test("emits an error frame when the event iterator throws", async () => {
    async function* failingEvents(): AsyncGenerator<IRStreamEvent, void, void> {
      yield { type: "text_delta", text: "partial" };
      throw new Error("upstream exploded");
    }
    const frames = await framesOf(failingEvents());
    expect(frames).not.toContain("[DONE]");
    const chunks = parseChunks(frames);
    expect(chunks.at(-1)).toEqual({
      error: { message: "upstream exploded", type: "server_error", param: null, code: null },
    });
  });
});

describe("createChatStream edge cases", () => {
  test("emits role and finish when the event stream is empty", async () => {
    const frames = await runEvents([]);
    expect(frames.at(-1)).toBe("[DONE]");
    expect(parseChunks(frames)).toEqual([chunk({ role: "assistant" }), chunk({}, "stop")]);
  });

  test("closes gracefully when the event stream ends without finish", async () => {
    const frames = await runEvents([{ type: "text_delta", text: "hi" }]);
    expect(frames.at(-1)).toBe("[DONE]");
    expect(parseChunks(frames)).toEqual([
      chunk({ role: "assistant" }),
      chunk({ content: "hi" }),
      chunk({}, "stop"),
    ]);
  });
});
