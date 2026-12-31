import { describe, expect, test } from "bun:test";
import { parseChatRequest } from "../src/downstream/chat/request";
import { GatewayError } from "../src/errors";

function expectBadRequest(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError) {
      expect(error.status).toBe(400);
      expect(error.type).toBe("invalid_request_error");
      return error;
    }
    throw error;
  }
  throw new Error("Expected a 400 GatewayError to be thrown");
}

function chatBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: "test-model", messages: [{ role: "user", content: "hi" }], ...extra };
}

describe("parseChatRequest basics", () => {
  test("parses a minimal request", () => {
    const parsed = parseChatRequest(chatBody());
    expect(parsed.request).toEqual({
      model: "test-model",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    expect(parsed.stream).toBe(false);
    expect(parsed.includeUsage).toBe(false);
  });

  test("keeps the requested model name for routing", () => {
    const parsed = parseChatRequest(chatBody({ model: "fast-alias" }));
    expect(parsed.request.model).toBe("fast-alias");
  });

  test("maps system and developer roles to system", () => {
    const parsed = parseChatRequest({
      model: "m",
      messages: [
        { role: "system", content: "sys" },
        { role: "developer", content: [{ type: "text", text: "dev" }] },
        { role: "user", content: "u" },
      ],
    });
    expect(parsed.request.messages).toEqual([
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "system", content: [{ type: "text", text: "dev" }] },
      { role: "user", content: [{ type: "text", text: "u" }] },
    ]);
  });

  test("ignores benign unknown fields", () => {
    const parsed = parseChatRequest(
      chatBody({ user: "u1", metadata: { a: 1 }, seed: 7, store: false, service_tier: "auto" }),
    );
    expect(parsed.request.messages).toHaveLength(1);
  });
});

describe("parseChatRequest content parts", () => {
  test("parses text and image_url parts", () => {
    const parsed = parseChatRequest({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "https://example.com/a.png", detail: "high" } },
          ],
        },
      ],
    });
    expect(parsed.request.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", url: "https://example.com/a.png", detail: "high" },
        ],
      },
    ]);
  });

  test("accepts an image_url string and omits empty detail", () => {
    const parsed = parseChatRequest({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: "https://example.com/a.png", detail: "" } },
            { type: "image_url", image_url: "https://example.com/b.png" },
          ],
        },
      ],
    });
    expect(parsed.request.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "image", url: "https://example.com/a.png" },
          { type: "image", url: "https://example.com/b.png" },
        ],
      },
    ]);
  });

  test("rejects unsupported content part types", () => {
    const withPart = (part: unknown) => chatBody({ messages: [{ role: "user", content: [part] }] });
    expect(
      expectBadRequest(() =>
        parseChatRequest(
          withPart({ type: "input_audio", input_audio: { data: "x", format: "wav" } }),
        ),
      ).message,
    ).toContain("Audio input is not supported");
    expect(
      expectBadRequest(() => parseChatRequest(withPart({ type: "file", file: { file_data: "x" } })))
        .message,
    ).toContain("File content parts are not supported");
    expect(expectBadRequest(() => parseChatRequest(withPart({ type: "video" }))).message).toContain(
      "Unsupported content part type",
    );
  });

  test("rejects non-text content parts for system messages", () => {
    const body = chatBody({
      messages: [{ role: "system", content: [{ type: "image_url", image_url: "x" }] }],
    });
    expect(expectBadRequest(() => parseChatRequest(body)).message).toContain(
      "Only text content parts are supported for system messages",
    );
  });

  test("requires image_url.url", () => {
    const body = chatBody({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: {} }] }],
    });
    expect(expectBadRequest(() => parseChatRequest(body)).message).toContain("image_url.url");
  });
});

describe("parseChatRequest assistant messages", () => {
  test("parses assistant text, reasoning_content and tool calls", () => {
    const parsed = parseChatRequest({
      model: "m",
      messages: [
        { role: "user", content: "weather?" },
        {
          role: "assistant",
          content: null,
          reasoning_content: "need weather",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "sunny" },
      ],
    });
    expect(parsed.request.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "weather?" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "need weather" },
          { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool_result",
            toolCallId: "call_1",
            name: "get_weather",
            content: [{ type: "text", text: "sunny" }],
          },
        ],
      },
    ]);
  });

  test("stringifies object tool arguments and generates missing tool call ids", () => {
    const parsed = parseChatRequest({
      model: "m",
      messages: [
        {
          role: "assistant",
          tool_calls: [{ function: { name: "f", arguments: { a: 1 } } }],
        },
      ],
    });
    const message = parsed.request.messages[0];
    expect(message?.role).toBe("assistant");
    const part = message?.content[0];
    expect(part?.type).toBe("tool_call");
    if (part?.type !== "tool_call") throw new Error("expected a tool_call part");
    expect(part.name).toBe("f");
    expect(part.arguments).toBe('{"a":1}');
    expect(part.id).toMatch(/^call_[0-9a-f]{32}$/);
  });

  test("parses assistant refusal parts as text", () => {
    const parsed = parseChatRequest({
      model: "m",
      messages: [{ role: "assistant", content: [{ type: "refusal", refusal: "cannot help" }] }],
    });
    expect(parsed.request.messages).toEqual([
      { role: "assistant", content: [{ type: "text", text: "cannot help" }] },
    ]);
  });

  test("rejects legacy assistant function_call and empty assistant messages", () => {
    const legacy = chatBody({
      messages: [{ role: "assistant", content: null, function_call: { name: "f" } }],
    });
    expect(expectBadRequest(() => parseChatRequest(legacy)).message).toContain("function_call");
    const empty = chatBody({ messages: [{ role: "assistant", content: null }] });
    expect(expectBadRequest(() => parseChatRequest(empty)).message).toContain(
      "must include content, tool_calls, or reasoning_content",
    );
  });
});

describe("parseChatRequest tool messages", () => {
  test("requires tool_call_id on tool messages", () => {
    const body = chatBody({ messages: [{ role: "tool", content: "x" }] });
    expect(expectBadRequest(() => parseChatRequest(body)).message).toContain("tool_call_id");
  });
});

describe("parseChatRequest tools and tool_choice", () => {
  test("maps function tools", () => {
    const parsed = parseChatRequest(
      chatBody({
        tools: [
          {
            type: "function",
            function: {
              name: "get_weather",
              description: "Get weather",
              parameters: { type: "object", properties: { city: { type: "string" } } },
              strict: true,
            },
          },
        ],
      }),
    );
    expect(parsed.request.tools).toEqual([
      {
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
        strict: true,
      },
    ]);
  });

  test("rejects non-function tools", () => {
    const body = chatBody({ tools: [{ type: "web_search" }] });
    expect(expectBadRequest(() => parseChatRequest(body)).message).toContain(
      "Only function tools are supported",
    );
  });

  test("maps string tool_choice values", () => {
    for (const [input, expected] of [
      ["auto", { type: "auto" }],
      ["none", { type: "none" }],
      ["required", { type: "required" }],
    ] as const) {
      expect(parseChatRequest(chatBody({ tool_choice: input })).request.toolChoice).toEqual(
        expected,
      );
    }
  });

  test("maps named function tool_choice", () => {
    const parsed = parseChatRequest(
      chatBody({ tool_choice: { type: "function", function: { name: "get_weather" } } }),
    );
    expect(parsed.request.toolChoice).toEqual({ type: "tool", name: "get_weather" });
  });

  test("rejects unsupported tool_choice values", () => {
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ tool_choice: "any" }))).message,
    ).toContain("Unsupported `tool_choice` value");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ tool_choice: { type: "web_search" } })))
        .message,
    ).toContain("Unsupported `tool_choice` type");
    expect(
      expectBadRequest(() =>
        parseChatRequest(chatBody({ tool_choice: { type: "function", function: {} } })),
      ).message,
    ).toContain("tool_choice.function.name");
  });

  test("drops an empty tools array", () => {
    expect(parseChatRequest(chatBody({ tools: [] })).request.tools).toBeUndefined();
  });
});

describe("parseChatRequest generation parameters", () => {
  test("prefers max_completion_tokens and falls back to max_tokens", () => {
    expect(
      parseChatRequest(chatBody({ max_completion_tokens: 100, max_tokens: 50 })).request.maxTokens,
    ).toBe(100);
    expect(parseChatRequest(chatBody({ max_tokens: 50 })).request.maxTokens).toBe(50);
  });

  test("rejects invalid max token values", () => {
    for (const value of [0, -1, 1.5, "100"]) {
      expect(
        expectBadRequest(() => parseChatRequest(chatBody({ max_tokens: value }))).message,
      ).toBe("`max_completion_tokens` (or `max_tokens`) must be a positive integer.");
    }
  });

  test("maps sampling and stop parameters", () => {
    const parsed = parseChatRequest(
      chatBody({
        temperature: 0.2,
        top_p: 0.9,
        stop: "END",
        parallel_tool_calls: false,
      }),
    );
    expect(parsed.request.temperature).toBe(0.2);
    expect(parsed.request.topP).toBe(0.9);
    expect(parsed.request.stop).toEqual(["END"]);
    expect(parsed.request.parallelToolCalls).toBe(false);
    const arrayStop = parseChatRequest(chatBody({ stop: ["a", "", "b"] }));
    expect(arrayStop.request.stop).toEqual(["a", "b"]);
  });

  test("rejects invalid sampling and stop values", () => {
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ temperature: "hot" }))).message,
    ).toContain("`temperature` must be a number");
    expect(expectBadRequest(() => parseChatRequest(chatBody({ stop: [1] }))).message).toContain(
      "`stop` must be a string or an array of strings",
    );
  });
});

describe("parseChatRequest response format and stream options", () => {
  test("maps response_format variants", () => {
    expect(
      parseChatRequest(chatBody({ response_format: { type: "text" } })).request.responseFormat,
    ).toEqual({ type: "text" });
    expect(
      parseChatRequest(chatBody({ response_format: { type: "json_object" } })).request
        .responseFormat,
    ).toEqual({ type: "json_object" });
    const schema = parseChatRequest(
      chatBody({
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "answer",
            description: "desc",
            schema: { type: "object" },
            strict: true,
          },
        },
      }),
    );
    expect(schema.request.responseFormat).toEqual({
      type: "json_schema",
      name: "answer",
      description: "desc",
      schema: { type: "object" },
      strict: true,
    });
  });

  test("rejects malformed response_format values", () => {
    expect(
      expectBadRequest(() =>
        parseChatRequest(chatBody({ response_format: { type: "json_schema" } })),
      ).message,
    ).toContain("response_format.json_schema");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ response_format: { type: "grammar" } })))
        .message,
    ).toContain("Unsupported `response_format.type`");
  });

  test("maps reasoning_effort and stream options", () => {
    const parsed = parseChatRequest(
      chatBody({ reasoning_effort: "high", stream: true, stream_options: { include_usage: true } }),
    );
    expect(parsed.request.reasoning).toEqual({ effort: "high" });
    expect(parsed.stream).toBe(true);
    expect(parsed.includeUsage).toBe(true);
    expect(parseChatRequest(chatBody({ reasoning_effort: "" })).request.reasoning).toBeUndefined();
    expect(
      parseChatRequest(chatBody({ stream: true, stream_options: { include_usage: false } }))
        .includeUsage,
    ).toBe(false);
  });
});

describe("parseChatRequest unsupported features", () => {
  test("rejects multiple choices, audio output and non-text modalities", () => {
    expect(expectBadRequest(() => parseChatRequest(chatBody({ n: 2 }))).message).toContain(
      "Only `n: 1` is supported",
    );
    expect(parseChatRequest(chatBody({ n: 1 })).request.model).toBe("test-model");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ audio: { voice: "alloy" } }))).message,
    ).toContain("Audio output");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ modalities: ["text", "audio"] }))).message,
    ).toContain("Only text output modalities are supported");
    expect(parseChatRequest(chatBody({ modalities: ["text"] })).request.model).toBe("test-model");
  });

  test("rejects legacy functions and function_call fields", () => {
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ functions: [{ name: "f" }] }))).message,
    ).toContain("Legacy `functions` is not supported");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ function_call: "auto" }))).message,
    ).toContain("Legacy `function_call` is not supported");
  });
});

describe("parseChatRequest invalid bodies", () => {
  test("rejects non-object bodies and missing model or messages", () => {
    expect(expectBadRequest(() => parseChatRequest(null)).message).toBe(
      "Request body must be a JSON object.",
    );
    expect(expectBadRequest(() => parseChatRequest([])).message).toBe(
      "Request body must be a JSON object.",
    );
    expect(expectBadRequest(() => parseChatRequest({ messages: [] })).message).toContain("`model`");
    expect(
      expectBadRequest(() => parseChatRequest({ model: "  ", messages: [] })).message,
    ).toContain("`model`");
    expect(expectBadRequest(() => parseChatRequest({ model: "m" })).message).toContain(
      "`messages` is required",
    );
    expect(
      expectBadRequest(() => parseChatRequest({ model: "m", messages: [] })).message,
    ).toContain("`messages` is required");
  });

  test("rejects malformed messages and roles", () => {
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ messages: ["hi"] }))).message,
    ).toContain("`messages[0]` must be an object");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ messages: [{ content: "x" }] }))).message,
    ).toContain("`messages[0].role` is required");
    expect(
      expectBadRequest(() =>
        parseChatRequest(chatBody({ messages: [{ role: "wizard", content: "x" }] })),
      ).message,
    ).toContain("Unsupported message role 'wizard'");
    expect(
      expectBadRequest(() => parseChatRequest(chatBody({ messages: [{ role: "user" }] }))).message,
    ).toContain("must be a string or an array of content parts");
  });
});
