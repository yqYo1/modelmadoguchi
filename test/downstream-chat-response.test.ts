import { describe, expect, test } from "bun:test";
import {
  formatChatResponse,
  formatChatUsage,
  resolveChatFinishReason,
} from "../src/downstream/chat/response";
import type { IRResponse } from "../src/ir/types";

const CONTEXT = { id: "chatcmpl-1", created: 1700000000, model: "test-model" };

function textResponse(text: string, extra: Partial<IRResponse> = {}): IRResponse {
  return { content: [{ type: "text", text }], finishReason: "stop", ...extra };
}

describe("formatChatResponse text", () => {
  test("formats a plain text response", () => {
    const formatted = formatChatResponse(textResponse("Hello!"), CONTEXT);
    expect(formatted).toEqual({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1700000000,
      model: "test-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello!" },
          finish_reason: "stop",
        },
      ],
    });
  });

  test("omits reasoning_content and tool_calls when absent", () => {
    const formatted = formatChatResponse(textResponse("hi"), CONTEXT);
    const json = JSON.stringify(formatted);
    expect(json).not.toContain("reasoning_content");
    expect(json).not.toContain("tool_calls");
  });

  test("concatenates multiple text parts", () => {
    const response: IRResponse = {
      content: [
        { type: "text", text: "Hello" },
        { type: "text", text: " world" },
      ],
      finishReason: "stop",
    };
    const formatted = formatChatResponse(response, CONTEXT);
    expect(formatted.choices).toEqual([
      { index: 0, message: { role: "assistant", content: "Hello world" }, finish_reason: "stop" },
    ]);
  });
});

describe("formatChatResponse reasoning and tool calls", () => {
  test("exposes reasoning_content alongside text", () => {
    const response: IRResponse = {
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "text", text: "answer" },
      ],
      finishReason: "stop",
    };
    expect(formatChatResponse(response, CONTEXT).choices).toEqual([
      {
        index: 0,
        message: { role: "assistant", content: "answer", reasoning_content: "thinking" },
        finish_reason: "stop",
      },
    ]);
  });

  test("sets content to null when only reasoning is present", () => {
    const response: IRResponse = {
      content: [{ type: "reasoning", text: "thinking" }],
      finishReason: "stop",
    };
    expect(formatChatResponse(response, CONTEXT).choices).toEqual([
      {
        index: 0,
        message: { role: "assistant", content: null, reasoning_content: "thinking" },
        finish_reason: "stop",
      },
    ]);
  });

  test("formats tool calls and reports tool_calls finish reason", () => {
    const response: IRResponse = {
      content: [
        { type: "text", text: "checking" },
        { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
      ],
      finishReason: "stop",
    };
    expect(formatChatResponse(response, CONTEXT).choices).toEqual([
      {
        index: 0,
        message: {
          role: "assistant",
          content: "checking",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
            },
          ],
        },
        finish_reason: "tool_calls",
      },
    ]);
  });

  test("sets content to null when only tool calls are present", () => {
    const response: IRResponse = {
      content: [{ type: "tool_call", id: "call_1", name: "f", arguments: "{}" }],
      finishReason: "tool_calls",
    };
    expect(formatChatResponse(response, CONTEXT).choices).toEqual([
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "f", arguments: "{}" } },
          ],
        },
        finish_reason: "tool_calls",
      },
    ]);
  });
});

describe("formatChatResponse finish reasons", () => {
  test("preserves length and content_filter even with tool calls", () => {
    const toolCall = { type: "tool_call", id: "call_1", name: "f", arguments: "{}" } as const;
    const expectedMessage = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }],
    };
    const length = formatChatResponse({ content: [toolCall], finishReason: "length" }, CONTEXT);
    expect(length.choices).toEqual([
      { index: 0, message: expectedMessage, finish_reason: "length" },
    ]);
    const filtered = formatChatResponse(
      { content: [toolCall], finishReason: "content_filter" },
      CONTEXT,
    );
    expect(filtered.choices).toEqual([
      { index: 0, message: expectedMessage, finish_reason: "content_filter" },
    ]);
  });
});

describe("formatChatResponse usage", () => {
  test("maps token counts and details", () => {
    const response = textResponse("hi", {
      usage: {
        inputTokens: 19,
        outputTokens: 10,
        totalTokens: 29,
        cachedInputTokens: 4,
        cacheWriteTokens: 2,
        reasoningTokens: 3,
      },
    });
    expect(formatChatResponse(response, CONTEXT).usage).toEqual({
      prompt_tokens: 19,
      completion_tokens: 10,
      total_tokens: 29,
      prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 3 },
    });
  });

  test("computes total_tokens and defaults missing counts", () => {
    expect(formatChatResponse(textResponse("hi", { usage: {} }), CONTEXT).usage).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
    expect(
      formatChatResponse(
        textResponse("hi", { usage: { inputTokens: 3, outputTokens: 4 } }),
        CONTEXT,
      ).usage,
    ).toEqual({ prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });
  });

  test("omits usage when the response has none", () => {
    expect("usage" in formatChatResponse(textResponse("hi"), CONTEXT)).toBe(false);
  });

  test("omits detail objects when details are absent", () => {
    expect(formatChatUsage({ inputTokens: 1, outputTokens: 2 })).toEqual({
      prompt_tokens: 1,
      completion_tokens: 2,
      total_tokens: 3,
    });
  });
});

describe("resolveChatFinishReason", () => {
  test("maps IR reasons with tool-call awareness", () => {
    expect(resolveChatFinishReason("stop", false)).toBe("stop");
    expect(resolveChatFinishReason("stop", true)).toBe("tool_calls");
    expect(resolveChatFinishReason("tool_calls", false)).toBe("tool_calls");
    expect(resolveChatFinishReason("tool_calls", true)).toBe("tool_calls");
    expect(resolveChatFinishReason("length", true)).toBe("length");
    expect(resolveChatFinishReason("content_filter", true)).toBe("content_filter");
    expect(resolveChatFinishReason("other", false)).toBe("stop");
  });
});
