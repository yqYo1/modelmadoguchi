import { describe, expect, test } from "bun:test";
import { GatewayError } from "../src/errors";
import { createResponseAccumulator, responseToAssistantMessage } from "../src/ir/accumulate";
import type { IRResponse, IRStreamEvent } from "../src/ir/types";

function fold(events: readonly IRStreamEvent[]): IRResponse {
  const accumulator = createResponseAccumulator();
  for (const event of events) accumulator.push(event);
  return accumulator.toResponse();
}

describe("createResponseAccumulator content", () => {
  test("produces an empty stop response by default", () => {
    const accumulator = createResponseAccumulator();
    expect(accumulator.toResponse()).toEqual({ content: [], finishReason: "stop" });
    expect(accumulator.hasFinish()).toBe(false);
    expect(accumulator.hasError()).toBe(false);
  });

  test("records id and model from start events", () => {
    const response = fold([
      { type: "start", id: "resp_1", model: "gpt-x" },
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(response).toEqual({
      id: "resp_1",
      model: "gpt-x",
      content: [{ type: "text", text: "hi" }],
      finishReason: "stop",
    });
  });

  test("ignores undefined id and model on start", () => {
    const response = fold([{ type: "start" }, { type: "finish", finishReason: "stop" }]);
    expect("id" in response).toBe(false);
    expect("model" in response).toBe(false);
  });

  test("concatenates text and reasoning deltas in part order", () => {
    const response = fold([
      { type: "text_delta", text: "Hello" },
      { type: "reasoning_delta", text: "Let me " },
      { type: "text_delta", text: " world" },
      { type: "reasoning_delta", text: "think." },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(response.content).toEqual([
      { type: "reasoning", text: "Let me think." },
      { type: "text", text: "Hello world" },
    ]);
  });

  test("omits empty reasoning and text parts", () => {
    const response = fold([
      { type: "reasoning_delta", text: "" },
      { type: "text_delta", text: "" },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(response.content).toEqual([]);
  });
});

describe("createResponseAccumulator tool calls", () => {
  test("assembles tool calls sorted by index", () => {
    const response = fold([
      { type: "start", id: "resp_1" },
      { type: "tool_call_start", index: 1, id: "call_b", name: "second" },
      { type: "tool_call_start", index: 0, id: "call_a", name: "first" },
      { type: "tool_call_delta", index: 1, argumentsDelta: '{"b":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"a":' },
      { type: "tool_call_delta", index: 1, argumentsDelta: "2}" },
      { type: "tool_call_delta", index: 0, argumentsDelta: "1}" },
      { type: "tool_call_end", index: 1 },
      { type: "tool_call_end", index: 0 },
      { type: "finish", finishReason: "tool_calls" },
    ]);
    expect(response.content).toEqual([
      { type: "tool_call", id: "call_a", name: "first", arguments: '{"a":1}' },
      { type: "tool_call", id: "call_b", name: "second", arguments: '{"b":2}' },
    ]);
    expect(response.finishReason).toBe("tool_calls");
  });

  test("ignores tool deltas for unknown indexes", () => {
    const response = fold([
      { type: "tool_call_delta", index: 7, argumentsDelta: "{}" },
      { type: "tool_call_end", index: 7 },
      { type: "finish", finishReason: "stop" },
    ]);
    expect(response.content).toEqual([]);
  });

  test("defaults finish reason to tool_calls when tool calls exist", () => {
    const response = fold([{ type: "tool_call_start", index: 0, id: "call_a", name: "f" }]);
    expect(response.finishReason).toBe("tool_calls");
  });

  test("prefers the explicit finish reason", () => {
    const response = fold([
      { type: "tool_call_start", index: 0, id: "call_a", name: "f" },
      { type: "finish", finishReason: "length" },
    ]);
    expect(response.finishReason).toBe("length");
  });
});

describe("createResponseAccumulator usage and flags", () => {
  test("merges usage events and finish usage", () => {
    const response = fold([
      { type: "usage", usage: { inputTokens: 10, outputTokens: 1 } },
      { type: "usage", usage: { outputTokens: 2, reasoningTokens: 1 } },
      { type: "finish", finishReason: "stop", usage: { outputTokens: 3, totalTokens: 13 } },
    ]);
    expect(response.usage).toEqual({
      inputTokens: 10,
      outputTokens: 3,
      totalTokens: 13,
      reasoningTokens: 1,
    });
  });

  test("tracks hasFinish and hasError flags", () => {
    const accumulator = createResponseAccumulator();
    accumulator.push({ type: "text_delta", text: "x" });
    expect(accumulator.hasFinish()).toBe(false);
    expect(accumulator.hasError()).toBe(false);
    accumulator.push({ type: "error", error: new GatewayError({ status: 500, message: "boom" }) });
    expect(accumulator.hasError()).toBe(true);
    accumulator.push({ type: "finish", finishReason: "stop" });
    expect(accumulator.hasFinish()).toBe(true);
  });
});

describe("responseToAssistantMessage", () => {
  test("wraps response content in an assistant message", () => {
    const response: IRResponse = {
      content: [
        { type: "text", text: "hi" },
        { type: "tool_call", id: "call_1", name: "f", arguments: "{}" },
      ],
      finishReason: "tool_calls",
    };
    const message = responseToAssistantMessage(response);
    expect(message).toEqual({ role: "assistant", content: response.content });
    expect(message.content).toBe(response.content);
  });

  test("supports empty content", () => {
    const message = responseToAssistantMessage({ content: [], finishReason: "stop" });
    expect(message).toEqual({ role: "assistant", content: [] });
  });
});
