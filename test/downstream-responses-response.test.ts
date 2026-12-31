import { describe, expect, test } from "bun:test";
import { formatResponsesResponse, mapResponsesUsage } from "../src/downstream/responses/response";
import type { IRResponse } from "../src/ir/types";
import { isRecord } from "../src/util/json";

const CONTEXT = { id: "resp_1", createdAt: 1700000000, model: "test-model" };

function outputOf(formatted: Record<string, unknown>): Record<string, unknown>[] {
  const output = formatted.output;
  if (!Array.isArray(output)) throw new Error("output must be an array");
  const items: Record<string, unknown>[] = [];
  for (const item of output) {
    if (isRecord(item)) items.push(item);
  }
  return items;
}

function textOnlyResponse(extra: Partial<IRResponse> = {}): IRResponse {
  return { content: [{ type: "text", text: "Hello!" }], finishReason: "stop", ...extra };
}

describe("formatResponsesResponse envelope", () => {
  test("builds the raw response envelope for text output", () => {
    const formatted = formatResponsesResponse(textOnlyResponse(), CONTEXT);
    expect(formatted.id).toBe("resp_1");
    expect(formatted.object).toBe("response");
    expect(formatted.created_at).toBe(1700000000);
    expect(formatted.status).toBe("completed");
    expect(formatted.error).toBeNull();
    expect(formatted.incomplete_details).toBeNull();
    expect(formatted.instructions).toBeNull();
    expect(formatted.model).toBe("test-model");
    expect("output_text" in formatted).toBe(false);
    expect("previous_response_id" in formatted).toBe(false);
  });

  test("formats a message output item with a generated msg_ id", () => {
    const output = outputOf(formatResponsesResponse(textOnlyResponse(), CONTEXT));
    expect(output).toHaveLength(1);
    const item = output[0];
    expect(item?.id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(item?.type).toBe("message");
    expect(item?.status).toBe("completed");
    expect(item?.role).toBe("assistant");
    expect(item?.content).toEqual([
      { type: "output_text", text: "Hello!", annotations: [], logprobs: [] },
    ]);
  });

  test("includes previous_response_id when provided", () => {
    const formatted = formatResponsesResponse(textOnlyResponse(), {
      ...CONTEXT,
      previousResponseId: "resp_prev",
    });
    expect(formatted.previous_response_id).toBe("resp_prev");
  });
});

describe("formatResponsesResponse output items", () => {
  test("formats reasoning, text and tool call items in order", () => {
    const response: IRResponse = {
      content: [
        {
          type: "reasoning",
          text: "thinking",
          opaque: { openaiResponses: { encryptedContent: "enc" } },
        },
        { type: "text", text: "answer" },
        { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
      ],
      finishReason: "tool_calls",
    };
    const output = outputOf(formatResponsesResponse(response, CONTEXT));
    expect(output).toHaveLength(3);
    expect(output[0]).toEqual({
      id: output[0]?.id,
      type: "reasoning",
      summary: [{ type: "summary_text", text: "thinking" }],
      status: "completed",
      encrypted_content: "enc",
    });
    expect(output[0]?.id).toMatch(/^rs_/);
    expect(output[1]).toEqual({
      id: output[1]?.id,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "answer", annotations: [], logprobs: [] }],
    });
    expect(output[1]?.id).toMatch(/^msg_/);
    expect(output[2]).toEqual({
      id: output[2]?.id,
      type: "function_call",
      call_id: "call_1",
      name: "get_weather",
      arguments: '{"city":"Tokyo"}',
      status: "completed",
    });
    expect(output[2]?.id).toMatch(/^fc_/);
  });

  test("omits encrypted_content when absent and allows empty reasoning summaries", () => {
    const response: IRResponse = {
      content: [{ type: "reasoning", text: "" }],
      finishReason: "stop",
    };
    const output = outputOf(formatResponsesResponse(response, CONTEXT));
    expect(output).toHaveLength(1);
    expect(output[0]?.summary).toEqual([]);
    expect("encrypted_content" in (output[0] ?? {})).toBe(false);
  });

  test("emits no output items for empty content", () => {
    const formatted = formatResponsesResponse({ content: [], finishReason: "stop" }, CONTEXT);
    expect(formatted.output).toEqual([]);
    expect(formatted.status).toBe("completed");
  });
});

describe("formatResponsesResponse usage and status", () => {
  test("maps usage details", () => {
    const response = textOnlyResponse({
      usage: {
        inputTokens: 139,
        outputTokens: 438,
        totalTokens: 577,
        cachedInputTokens: 4,
        cacheWriteTokens: 2,
        reasoningTokens: 64,
      },
    });
    expect(formatResponsesResponse(response, CONTEXT).usage).toEqual({
      input_tokens: 139,
      input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
      output_tokens: 438,
      output_tokens_details: { reasoning_tokens: 64 },
      total_tokens: 577,
    });
  });

  test("defaults missing usage to zeros and computes total", () => {
    expect(formatResponsesResponse(textOnlyResponse(), CONTEXT).usage).toEqual({
      input_tokens: 0,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 0,
    });
    expect(mapResponsesUsage({ inputTokens: 3, outputTokens: 4 })).toEqual({
      input_tokens: 3,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 4,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 7,
    });
  });

  test("maps length to incomplete with max_output_tokens", () => {
    const formatted = formatResponsesResponse(
      textOnlyResponse({ finishReason: "length" }),
      CONTEXT,
    );
    expect(formatted.status).toBe("incomplete");
    expect(formatted.incomplete_details).toEqual({ reason: "max_output_tokens" });
  });

  test("maps content_filter to incomplete with content_filter", () => {
    const formatted = formatResponsesResponse(
      textOnlyResponse({ finishReason: "content_filter" }),
      CONTEXT,
    );
    expect(formatted.status).toBe("incomplete");
    expect(formatted.incomplete_details).toEqual({ reason: "content_filter" });
  });

  test("maps tool_calls to completed", () => {
    const formatted = formatResponsesResponse(
      textOnlyResponse({ finishReason: "tool_calls" }),
      CONTEXT,
    );
    expect(formatted.status).toBe("completed");
    expect(formatted.incomplete_details).toBeNull();
  });
});
