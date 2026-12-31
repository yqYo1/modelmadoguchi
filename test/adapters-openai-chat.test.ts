import { describe, expect, test } from "bun:test";
import { openAIChatAdapter } from "../src/adapters/openai-chat";
import { GatewayError } from "../src/errors";
import type { IRRequest, IRStreamEvent } from "../src/ir/types";
import type { ResolvedTarget } from "../src/routing/types";
import { collectEvents, streamFromChunks } from "./helpers/streams";
import { jsonBody, makeTarget } from "./helpers/adapters";
import { sseFrame } from "./helpers/mock-upstream";

const target = makeTarget("openai-chat", "gpt-up", {
  baseUrl: "https://api.openai.com/v1/",
  apiKey: "sk-test",
  headers: { "x-org": "acme" },
});

function chatRequest(overrides: Partial<IRRequest> = {}): IRRequest {
  return {
    model: "gpt-up",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

function buildBody(
  request: IRRequest,
  stream = false,
  resolved: ResolvedTarget = target,
): Record<string, unknown> {
  return jsonBody(openAIChatAdapter.buildRequest(resolved, request, { stream }).body);
}

function errorOf(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error("Expected a GatewayError to be thrown");
}

const DONE = sseFrame("[DONE]");

function chunk(payload: Record<string, unknown>): string {
  return sseFrame(JSON.stringify(payload));
}

function deltaChunk(delta: Record<string, unknown>): string {
  return chunk({
    id: "chatcmpl-1",
    model: "gpt-up",
    choices: [{ index: 0, delta, finish_reason: null }],
  });
}

function toolChunk(toolCalls: readonly Record<string, unknown>[]): string {
  return deltaChunk({ tool_calls: toolCalls });
}

function finishChunk(finishReason: string): string {
  return chunk({
    id: "chatcmpl-1",
    model: "gpt-up",
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });
}

async function parseStream(frames: readonly string[]): Promise<IRStreamEvent[]> {
  return await collectEvents(openAIChatAdapter.parseStream(streamFromChunks(frames), target));
}

describe("openAIChatAdapter buildRequest URL and headers", () => {
  test("builds the chat completions URL and headers", () => {
    const built = openAIChatAdapter.buildRequest(target, chatRequest(), { stream: false });
    expect(built.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(built.headers).toEqual({
      "x-org": "acme",
      Authorization: "Bearer sk-test",
      "content-type": "application/json",
      accept: "application/json",
    });
  });

  test("uses the SSE accept header for streaming requests", () => {
    const built = openAIChatAdapter.buildRequest(target, chatRequest(), { stream: true });
    expect(built.headers.accept).toBe("text/event-stream");
  });

  test("omits Authorization when no API key is configured", () => {
    const keyless = makeTarget("openai-chat", "gpt-up", { headers: { "x-custom": "1" } });
    const built = openAIChatAdapter.buildRequest(keyless, chatRequest(), { stream: false });
    expect(built.headers).toEqual({
      "x-custom": "1",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect("Authorization" in built.headers).toBe(false);
  });
});

describe("openAIChatAdapter buildRequest messages", () => {
  test("builds a minimal payload", () => {
    expect(buildBody(chatRequest())).toEqual({
      model: "gpt-up",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    });
  });

  test("maps instructions, system, images, assistant tool calls and tool results", () => {
    const request: IRRequest = {
      model: "gpt-up",
      instructions: "be brief",
      messages: [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", url: "https://example.com/a.png", detail: "high" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "calling" },
            { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: [{ type: "text", text: "sunny" }],
            },
          ],
        },
      ],
    };
    expect(buildBody(request).messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "https://example.com/a.png", detail: "high" } },
        ],
      },
      {
        role: "assistant",
        content: "calling",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "sunny" },
    ]);
  });

  test("joins text-only user parts and sets null content for tool-only assistant turns", () => {
    const request: IRRequest = {
      model: "gpt-up",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_call", id: "call_1", name: "f", arguments: "" }],
        },
      ],
    };
    expect(buildBody(request).messages).toEqual([
      { role: "user", content: "ab" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
    ]);
  });
});

describe("openAIChatAdapter buildRequest tools", () => {
  test("maps function tools and named tool_choice", () => {
    const request = chatRequest({
      tools: [
        {
          name: "get_weather",
          description: "Get weather",
          parameters: { type: "object" },
          strict: true,
        },
      ],
      toolChoice: { type: "tool", name: "get_weather" },
    });
    const body = buildBody(request);
    expect(body.tools).toEqual([
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get weather",
          parameters: { type: "object" },
          strict: true,
        },
      },
    ]);
    expect(body.tool_choice).toEqual({ type: "function", function: { name: "get_weather" } });
  });
});

describe("openAIChatAdapter buildRequest parameters", () => {
  test("maps generation parameters", () => {
    const request = chatRequest({
      maxTokens: 128,
      temperature: 0.2,
      topP: 0.9,
      stop: ["END"],
      responseFormat: {
        type: "json_schema",
        name: "answer",
        description: "desc",
        schema: { type: "object" },
        strict: true,
      },
      reasoning: { effort: "high" },
      parallelToolCalls: false,
    });
    expect(buildBody(request)).toEqual({
      model: "gpt-up",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      max_completion_tokens: 128,
      temperature: 0.2,
      top_p: 0.9,
      stop: ["END"],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "answer",
          description: "desc",
          schema: { type: "object" },
          strict: true,
        },
      },
      reasoning_effort: "high",
      parallel_tool_calls: false,
    });
  });

  test("honours max_tokens_field from the provider config", () => {
    const legacy = makeTarget("openai-chat", "gpt-up", { maxTokensField: "max_tokens" });
    const body = buildBody(chatRequest({ maxTokens: 50 }), false, legacy);
    expect(body.max_tokens).toBe(50);
    expect("max_completion_tokens" in body).toBe(false);
  });
});

describe("openAIChatAdapter buildRequest option variants", () => {
  test("maps string tool_choice and response_format variants", () => {
    expect(buildBody(chatRequest({ toolChoice: { type: "auto" } })).tool_choice).toBe("auto");
    expect(buildBody(chatRequest({ toolChoice: { type: "none" } })).tool_choice).toBe("none");
    expect(buildBody(chatRequest({ toolChoice: { type: "required" } })).tool_choice).toBe(
      "required",
    );
    expect(buildBody(chatRequest({ responseFormat: { type: "text" } })).response_format).toEqual({
      type: "text",
    });
    expect(
      buildBody(chatRequest({ responseFormat: { type: "json_object" } })).response_format,
    ).toEqual({ type: "json_object" });
    expect(
      buildBody(
        chatRequest({ responseFormat: { type: "json_schema", schema: { type: "object" } } }),
      ).response_format,
    ).toEqual({
      type: "json_schema",
      json_schema: { name: "response", schema: { type: "object" } },
    });
  });
});

describe("openAIChatAdapter buildRequest streaming", () => {
  test("requests usage on streaming calls", () => {
    const body = buildBody(chatRequest({ maxTokens: 10 }), true);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.max_completion_tokens).toBe(10);
  });

  test("omits stream_options for non-streaming calls", () => {
    const body = buildBody(chatRequest());
    expect("stream_options" in body).toBe(false);
    expect("tools" in body).toBe(false);
    expect("temperature" in body).toBe(false);
  });
});

describe("openAIChatAdapter parseResponse text and usage", () => {
  test("parses text, id, model, finish reason and usage", () => {
    const json = {
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 1,
      model: "gpt-up-2026",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello!" },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 19,
        completion_tokens: 10,
        total_tokens: 29,
        prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    };
    expect(openAIChatAdapter.parseResponse(json, target)).toEqual({
      id: "chatcmpl-1",
      model: "gpt-up-2026",
      content: [{ type: "text", text: "Hello!" }],
      finishReason: "stop",
      usage: {
        inputTokens: 19,
        outputTokens: 10,
        totalTokens: 29,
        cachedInputTokens: 4,
        cacheWriteTokens: 2,
        reasoningTokens: 3,
      },
    });
  });
});

describe("openAIChatAdapter parseResponse reasoning and tool calls", () => {
  test("parses reasoning_content and tool calls", () => {
    const json = {
      id: "chatcmpl-2",
      model: "gpt-up",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            reasoning_content: "thinking",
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
      ],
    };
    expect(openAIChatAdapter.parseResponse(json, target)).toEqual({
      id: "chatcmpl-2",
      model: "gpt-up",
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
      ],
      finishReason: "tool_calls",
    });
  });
});

describe("openAIChatAdapter parseResponse content arrays and refusal", () => {
  test("parses content arrays and refusal fallbacks", () => {
    const arrayContent = {
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "a" },
              { type: "text", text: "b" },
            ],
          },
          finish_reason: "stop",
        },
      ],
    };
    expect(openAIChatAdapter.parseResponse(arrayContent, target).content).toEqual([
      { type: "text", text: "ab" },
    ]);
    const refusal = {
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: null, refusal: "cannot help" },
          finish_reason: "stop",
        },
      ],
    };
    expect(openAIChatAdapter.parseResponse(refusal, target).content).toEqual([
      { type: "text", text: "cannot help" },
    ]);
  });
});

describe("openAIChatAdapter parseResponse finish reasons", () => {
  test("maps finish_reason values and computes missing totals", () => {
    const finish = (finishReason: string | undefined) =>
      openAIChatAdapter.parseResponse(
        {
          choices: [
            { index: 0, message: { role: "assistant", content: "x" }, finish_reason: finishReason },
          ],
        },
        target,
      ).finishReason;
    expect(finish("stop")).toBe("stop");
    expect(finish("length")).toBe("length");
    expect(finish("tool_calls")).toBe("tool_calls");
    expect(finish("function_call")).toBe("tool_calls");
    expect(finish("content_filter")).toBe("content_filter");
    expect(finish("weird")).toBe("other");
    expect(finish(undefined)).toBe("stop");
    const partialUsage = openAIChatAdapter.parseResponse(
      {
        choices: [
          { index: 0, message: { role: "assistant", content: "x" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4 },
      },
      target,
    );
    expect(partialUsage.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  });
});

describe("openAIChatAdapter parseResponse errors", () => {
  test("rejects malformed payloads with 502 GatewayErrors", () => {
    for (const payload of [null, {}, { choices: [] }, { choices: [{ index: 0 }] }]) {
      const error = errorOf(() => openAIChatAdapter.parseResponse(payload, target));
      expect(error.status).toBe(502);
      expect(error.type).toBe("server_error");
      expect(error.message.startsWith("[openai]")).toBe(true);
    }
    expect(errorOf(() => openAIChatAdapter.parseResponse(null, target)).code).toBe(
      "upstream_invalid_response",
    );
    expect(
      errorOf(() => openAIChatAdapter.parseResponse({ choices: [] }, target)).message,
    ).toContain("choices array is empty");
    expect(
      errorOf(() => openAIChatAdapter.parseResponse({ choices: [{}] }, target)).message,
    ).toContain("choices[0].message is missing");
  });

  test("maps error envelopes to GatewayErrors", () => {
    const error = errorOf(() =>
      openAIChatAdapter.parseResponse(
        { error: { message: "upstream boom", type: "server_error", code: "oops" } },
        target,
      ),
    );
    expect(error.status).toBe(502);
    expect(error.message).toBe("[openai] upstream boom");
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("oops");
  });
});

describe("openAIChatAdapter parseStream text and usage", () => {
  test("parses text chunks, finish reason, usage chunk and [DONE]", async () => {
    const events = await parseStream([
      deltaChunk({ role: "assistant" }),
      deltaChunk({ content: "Hello" }),
      deltaChunk({ content: " world" }),
      finishChunk("stop"),
      chunk({
        id: "chatcmpl-1",
        model: "gpt-up",
        choices: [],
        usage: { prompt_tokens: 19, completion_tokens: 10, total_tokens: 29 },
      }),
      DONE,
    ]);
    expect(events).toEqual([
      { type: "start", id: "chatcmpl-1", model: "gpt-up" },
      { type: "text_delta", text: "Hello" },
      { type: "text_delta", text: " world" },
      { type: "usage", usage: { inputTokens: 19, outputTokens: 10, totalTokens: 29 } },
      {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 19, outputTokens: 10, totalTokens: 29 },
      },
    ]);
  });
});

describe("openAIChatAdapter parseStream reasoning and EOF", () => {
  test("emits reasoning deltas and finish_reason length", async () => {
    const events = await parseStream([
      deltaChunk({ reasoning_content: "think" }),
      deltaChunk({ content: "answer" }),
      finishChunk("length"),
      DONE,
    ]);
    expect(events).toEqual([
      { type: "start", id: "chatcmpl-1", model: "gpt-up" },
      { type: "reasoning_delta", text: "think" },
      { type: "text_delta", text: "answer" },
      { type: "finish", finishReason: "length" },
    ]);
  });

  test("emits finish at EOF when [DONE] is missing", async () => {
    const events = await parseStream([deltaChunk({ content: "hi" }), finishChunk("stop")]);
    expect(events).toEqual([
      { type: "start", id: "chatcmpl-1", model: "gpt-up" },
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop" },
    ]);
  });
});

describe("openAIChatAdapter parseStream tool calls", () => {
  test("assembles streamed tool calls keyed by index", async () => {
    const events = await parseStream([
      toolChunk([
        {
          index: 0,
          id: "call_1",
          type: "function",
          function: { name: "get_weather", arguments: "" },
        },
      ]),
      toolChunk([{ index: 0, function: { arguments: '{"city":' } }]),
      toolChunk([{ index: 0, function: { arguments: '"Tokyo"}' } }]),
      toolChunk([
        {
          index: 1,
          id: "call_2",
          type: "function",
          function: { name: "get_time", arguments: "{}" },
        },
      ]),
      finishChunk("tool_calls"),
      DONE,
    ]);
    expect(events).toEqual([
      { type: "start", id: "chatcmpl-1", model: "gpt-up" },
      { type: "tool_call_start", index: 0, id: "call_1", name: "get_weather" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"city":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"Tokyo"}' },
      { type: "tool_call_start", index: 1, id: "call_2", name: "get_time" },
      { type: "tool_call_delta", index: 1, argumentsDelta: "{}" },
      { type: "tool_call_end", index: 0 },
      { type: "tool_call_end", index: 1 },
      { type: "finish", finishReason: "tool_calls" },
    ]);
  });
});

describe("openAIChatAdapter parseStream buffered tool arguments", () => {
  test("buffers arguments when the tool name arrives in a later chunk", async () => {
    const events = await parseStream([
      toolChunk([{ index: 0, id: "call_1", function: { arguments: '{"a":' } }]),
      toolChunk([{ index: 0, function: { name: "f", arguments: "1}" } }]),
      DONE,
    ]);
    expect(events).toEqual([
      { type: "start", id: "chatcmpl-1", model: "gpt-up" },
      { type: "tool_call_start", index: 0, id: "call_1", name: "f" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"a":1}' },
      { type: "tool_call_end", index: 0 },
      { type: "finish", finishReason: "tool_calls" },
    ]);
  });
});

describe("openAIChatAdapter parseStream errors", () => {
  test("emits an error event for in-stream error payloads and stops", async () => {
    const events = await parseStream([
      chunk({
        id: "chatcmpl-1",
        model: "gpt-up",
        choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }],
      }),
      chunk({ error: { message: "upstream boom", type: "server_error", code: "oops" } }),
      chunk({
        id: "chatcmpl-1",
        model: "gpt-up",
        choices: [{ index: 0, delta: { content: "never" }, finish_reason: null }],
      }),
    ]);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: "start", id: "chatcmpl-1", model: "gpt-up" });
    expect(events[1]).toEqual({ type: "text_delta", text: "partial" });
    const errorEvent = events[2];
    expect(errorEvent?.type).toBe("error");
    if (errorEvent?.type !== "error") throw new Error("expected an error event");
    expect(errorEvent.error.status).toBe(502);
    expect(errorEvent.error.type).toBe("server_error");
    expect(errorEvent.error.code).toBe("oops");
    expect(errorEvent.error.message).toBe("[openai] upstream boom");
  });

  test("emits an error event for invalid JSON chunks", async () => {
    const events = await parseStream([sseFrame("not json")]);
    expect(events).toHaveLength(1);
    const errorEvent = events[0];
    expect(errorEvent?.type).toBe("error");
    if (errorEvent?.type !== "error") throw new Error("expected an error event");
    expect(errorEvent.error.status).toBe(502);
    expect(errorEvent.error.code).toBe("upstream_invalid_stream");
    expect(errorEvent.error.message).toBe("[openai] Invalid JSON in upstream stream");
  });
});

describe("openAIChatAdapter parseError", () => {
  test("maps OpenAI error envelopes preserving status, type, code and param", () => {
    const error = openAIChatAdapter.parseError(
      429,
      {
        error: {
          message: "slow down",
          type: "rate_limit_error",
          param: "model",
          code: "rate_limit_exceeded",
        },
      },
      "",
    );
    expect(error.status).toBe(429);
    expect(error.type).toBe("rate_limit_error");
    expect(error.code).toBe("rate_limit_exceeded");
    expect(error.param).toBe("model");
    expect(error.message).toBe("[openai] slow down");
  });

  test("derives the type from the status when missing", () => {
    const error = openAIChatAdapter.parseError(401, { error: { message: "bad key" } }, "");
    expect(error.status).toBe(401);
    expect(error.type).toBe("authentication_error");
    expect(error.code).toBeNull();
    expect(error.param).toBeNull();
    expect(error.message).toBe("[openai] bad key");
  });

  test("falls back to raw text and truncates long bodies", () => {
    const raw = openAIChatAdapter.parseError(502, undefined, "  bad gateway  ");
    expect(raw.status).toBe(502);
    expect(raw.type).toBe("server_error");
    expect(raw.message).toBe("[openai] bad gateway");
    const long = openAIChatAdapter.parseError(500, undefined, "x".repeat(600));
    expect(long.message).toBe(`[openai] ${"x".repeat(500)}`);
    const empty = openAIChatAdapter.parseError(503, {}, "");
    expect(empty.message).toBe("[openai] Upstream returned HTTP 503");
  });

  test("accepts direct message and string error fields", () => {
    expect(openAIChatAdapter.parseError(400, { message: "oops" }, "").message).toBe(
      "[openai] oops",
    );
    expect(openAIChatAdapter.parseError(400, { error: "oops" }, "").message).toBe("[openai] oops");
  });
});

describe("openAIChatAdapter embeddings", () => {
  test("builds embedding requests", () => {
    const embedTarget = makeTarget("openai-chat", "text-embedding-3-small", {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-test",
    });
    const built = openAIChatAdapter.buildEmbeddingRequest?.(embedTarget, {
      input: ["a", "b"],
      dimensions: 256,
    });
    expect(built?.url).toBe("https://api.openai.com/v1/embeddings");
    expect(built?.headers.Authorization).toBe("Bearer sk-test");
    expect(jsonBody(built?.body ?? "")).toEqual({
      model: "text-embedding-3-small",
      input: ["a", "b"],
      dimensions: 256,
    });
    const minimal = openAIChatAdapter.buildEmbeddingRequest?.(embedTarget, { input: ["a"] });
    expect(jsonBody(minimal?.body ?? "")).toEqual({
      model: "text-embedding-3-small",
      input: ["a"],
    });
  });

  test("parses embedding responses sorted by index", () => {
    const parsed = openAIChatAdapter.parseEmbeddingResponse?.(
      {
        data: [
          { index: 1, embedding: [0.3, 0.4] },
          { index: 0, embedding: [0.1, 0.2] },
        ],
        usage: { prompt_tokens: 5, total_tokens: 5 },
      },
      { input: ["a", "b"] },
    );
    expect(parsed).toEqual({
      embeddings: [
        [0.1, 0.2],
        [0.3, 0.4],
      ],
      usage: { promptTokens: 5, totalTokens: 5 },
    });
    const noUsage = openAIChatAdapter.parseEmbeddingResponse?.(
      { data: [{ index: 0, embedding: [1] }] },
      { input: ["a"] },
    );
    expect(noUsage).toEqual({ embeddings: [[1]] });
  });

  test("rejects malformed embedding responses", () => {
    const parse = (json: unknown, input: string[]) =>
      errorOf(() => openAIChatAdapter.parseEmbeddingResponse?.(json, { input }));
    expect(parse({ data: [{ index: 0, embedding: [1] }] }, ["a", "b"]).message).toContain(
      "expected 2 embeddings, received 1",
    );
    expect(parse({}, ["a"]).status).toBe(502);
    expect(parse({ data: [{ index: 0, embedding: ["x"] }] }, ["a"]).message).toContain(
      "non-numeric value",
    );
    expect(parse(null, ["a"]).message).toContain("body is not a JSON object");
    expect(
      parse({ error: { message: "nope", type: "invalid_request_error" } }, ["a"]).message,
    ).toBe("[openai] nope");
  });
});
