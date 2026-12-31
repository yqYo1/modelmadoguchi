import { describe, expect, test } from "bun:test";
import { anthropicAdapter } from "../src/adapters/anthropic";
import { GatewayError } from "../src/errors";
import type { IRRequest, IRStreamEvent } from "../src/ir/types";
import type { ResolvedTarget } from "../src/routing/types";
import { collectEvents, streamFromChunks } from "./helpers/streams";
import { jsonBody, makeTarget } from "./helpers/adapters";
import { sseFrame } from "./helpers/mock-upstream";

const target = makeTarget("anthropic", "claude-up", {
  baseUrl: "https://api.anthropic.com/v1",
  apiKey: "sk-ant",
  anthropicVersion: "2026-10-21",
  headers: { "x-org": "acme" },
});

function anthropicRequest(overrides: Partial<IRRequest> = {}): IRRequest {
  return {
    model: "claude-up",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

function buildBody(
  request: IRRequest,
  stream = false,
  resolved: ResolvedTarget = target,
): Record<string, unknown> {
  return jsonBody(anthropicAdapter.buildRequest(resolved, request, { stream }).body);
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

function eventFrame(name: string, payload: Record<string, unknown>): string {
  return sseFrame(JSON.stringify({ type: name, ...payload }), name);
}

async function parseStream(frames: readonly string[]): Promise<IRStreamEvent[]> {
  return await collectEvents(anthropicAdapter.parseStream(streamFromChunks(frames), target));
}

describe("anthropicAdapter buildRequest basics", () => {
  test("builds the messages URL and headers", () => {
    const built = anthropicAdapter.buildRequest(target, anthropicRequest(), { stream: false });
    expect(built.url).toBe("https://api.anthropic.com/v1/messages");
    expect(built.headers).toEqual({
      "x-org": "acme",
      "x-api-key": "sk-ant",
      "anthropic-version": "2026-10-21",
      "content-type": "application/json",
      accept: "application/json",
    });
  });

  test("uses the SSE accept header for streaming requests", () => {
    const built = anthropicAdapter.buildRequest(target, anthropicRequest(), { stream: true });
    expect(built.headers.accept).toBe("text/event-stream");
  });

  test("omits x-api-key when no API key is configured", () => {
    const keyless = makeTarget("anthropic", "claude-up");
    const built = anthropicAdapter.buildRequest(keyless, anthropicRequest(), { stream: false });
    expect("x-api-key" in built.headers).toBe(false);
    expect(built.headers["anthropic-version"]).toBe("2023-06-01");
  });

  test("builds a minimal payload with the default max_tokens", () => {
    expect(buildBody(anthropicRequest())).toEqual({
      model: "claude-up",
      max_tokens: 8192,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      stream: false,
    });
  });

  test("prefers request.maxTokens and configured default_max_tokens", () => {
    expect(buildBody(anthropicRequest({ maxTokens: 100 })).max_tokens).toBe(100);
    const custom = makeTarget("anthropic", "claude-up", { defaultMaxTokens: 4096 });
    expect(buildBody(anthropicRequest(), false, custom).max_tokens).toBe(4096);
  });
});

describe("anthropicAdapter buildRequest system prompt", () => {
  test("collects instructions and system messages into system", () => {
    const body = buildBody(
      anthropicRequest({
        instructions: "be brief",
        messages: [
          { role: "system", content: [{ type: "text", text: "sys" }] },
          { role: "user", content: [{ type: "text", text: "hi" }] },
        ],
      }),
    );
    expect(body.system).toBe("be brief\n\nsys");
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "hi" }] }]);
  });

  test("omits system when there is no system text", () => {
    expect("system" in buildBody(anthropicRequest())).toBe(false);
  });
});

describe("anthropicAdapter buildRequest content blocks", () => {
  test("maps user text and images", () => {
    const body = buildBody(
      anthropicRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
              { type: "image", url: "https://example.com/b.png" },
            ],
          },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
          },
          { type: "image", source: { type: "url", url: "https://example.com/b.png" } },
        ],
      },
    ]);
  });

  test("maps assistant text, signed thinking and tool_use blocks", () => {
    const body = buildBody(
      anthropicRequest({
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "thinking",
                opaque: { anthropic: { signature: "sig" } },
              },
              { type: "text", text: "calling" },
              {
                type: "tool_call",
                id: "call_1",
                name: "get_weather",
                arguments: '{"city":"Tokyo"}',
              },
            ],
          },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "thinking", signature: "sig" },
          { type: "text", text: "calling" },
          { type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Tokyo" } },
        ],
      },
    ]);
  });
});

describe("anthropicAdapter buildRequest reasoning and tool result blocks", () => {
  test("drops unsigned reasoning and maps redacted thinking", () => {
    const body = buildBody(
      anthropicRequest({
        messages: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "unsigned" },
              { type: "reasoning", text: "", opaque: { anthropic: { redactedData: "opaque" } } },
              { type: "text", text: "answer" },
            ],
          },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "opaque" },
          { type: "text", text: "answer" },
        ],
      },
    ]);
  });

  test("maps tool results into user tool_result blocks", () => {
    const body = buildBody(
      anthropicRequest({
        messages: [
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "call_1",
                content: [{ type: "text", text: "sunny" }],
                isError: true,
              },
            ],
          },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "sunny",
            is_error: true,
          },
        ],
      },
    ]);
  });
});

describe("anthropicAdapter buildRequest message ordering", () => {
  test("merges consecutive same-role messages and puts text before tool_result", () => {
    const body = buildBody(
      anthropicRequest({
        messages: [
          { role: "user", content: [{ type: "text", text: "a" }] },
          { role: "user", content: [{ type: "text", text: "b" }] },
          {
            role: "assistant",
            content: [{ type: "tool_call", id: "call.1", name: "get_weather", arguments: "{}" }],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "call.1",
                content: [{ type: "text", text: "sunny" }],
              },
            ],
          },
          { role: "user", content: [{ type: "text", text: "more" }] },
        ],
      }),
    );
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "more" },
          { type: "tool_result", tool_use_id: "call_1", content: "sunny" },
        ],
      },
    ]);
  });
});

describe("anthropicAdapter buildRequest tools", () => {
  test("maps tools with input_schema defaults", () => {
    const body = buildBody(
      anthropicRequest({
        tools: [
          {
            name: "get_weather",
            description: "Get weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
            strict: true,
          },
          { name: "no_params" },
        ],
      }),
    );
    expect(body.tools).toEqual([
      {
        name: "get_weather",
        description: "Get weather",
        input_schema: { type: "object", properties: { city: { type: "string" } } },
        strict: true,
      },
      { name: "no_params", input_schema: { type: "object", properties: {} } },
    ]);
  });

  test("maps tool_choice values", () => {
    const choice = (toolChoice: IRRequest["toolChoice"]) =>
      buildBody(anthropicRequest({ toolChoice })).tool_choice;
    expect(choice({ type: "auto" })).toEqual({ type: "auto" });
    expect(choice({ type: "none" })).toEqual({ type: "none" });
    expect(choice({ type: "required" })).toEqual({ type: "any" });
    expect(choice({ type: "tool", name: "get_weather" })).toEqual({
      type: "tool",
      name: "get_weather",
    });
  });

  test("adds disable_parallel_tool_use when parallel tool calls are disabled", () => {
    const tools = [{ name: "f" }];
    const auto = buildBody(anthropicRequest({ tools, parallelToolCalls: false })).tool_choice;
    expect(auto).toEqual({ type: "auto", disable_parallel_tool_use: true });
    const forced = buildBody(
      anthropicRequest({
        tools,
        parallelToolCalls: false,
        toolChoice: { type: "tool", name: "f" },
      }),
    ).tool_choice;
    expect(forced).toEqual({ type: "tool", name: "f", disable_parallel_tool_use: true });
    const none = buildBody(
      anthropicRequest({ tools, parallelToolCalls: false, toolChoice: { type: "none" } }),
    ).tool_choice;
    expect(none).toEqual({ type: "none" });
  });
});

describe("anthropicAdapter buildRequest sampling and reasoning", () => {
  test("forwards sampling parameters and stop sequences", () => {
    const body = buildBody(
      anthropicRequest({ temperature: 0.2, topP: 0.9, topK: 5, stop: ["END"], maxTokens: 10 }),
    );
    expect(body.temperature).toBe(0.2);
    expect(body.top_p).toBe(0.9);
    expect(body.top_k).toBe(5);
    expect(body.stop_sequences).toEqual(["END"]);
    const silent = makeTarget("anthropic", "claude-up", { sendSamplingParams: false });
    const noSampling = buildBody(
      anthropicRequest({ temperature: 0.2, topP: 0.9, stop: ["END"] }),
      false,
      silent,
    );
    expect("temperature" in noSampling).toBe(false);
    expect("top_p" in noSampling).toBe(false);
    expect(noSampling.stop_sequences).toEqual(["END"]);
  });

  test("maps reasoning effort to adaptive thinking and output_config", () => {
    const high = buildBody(anthropicRequest({ reasoning: { effort: "high" } }));
    expect(high.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(high.output_config).toEqual({ effort: "high" });
    const minimal = buildBody(anthropicRequest({ reasoning: { effort: "minimal" } }));
    expect(minimal.output_config).toEqual({ effort: "low" });
    const none = buildBody(anthropicRequest({ reasoning: { effort: "none" } }));
    expect("thinking" in none).toBe(false);
    expect("output_config" in none).toBe(false);
  });

  test("maps json_schema response format into output_config.format", () => {
    const body = buildBody(
      anthropicRequest({
        reasoning: { effort: "medium" },
        responseFormat: { type: "json_schema", schema: { type: "object" } },
      }),
    );
    expect(body.output_config).toEqual({
      effort: "medium",
      format: { type: "json_schema", schema: { type: "object" } },
    });
    const schemaOnly = buildBody(
      anthropicRequest({ responseFormat: { type: "json_schema", schema: { type: "object" } } }),
    );
    expect(schemaOnly.output_config).toEqual({
      format: { type: "json_schema", schema: { type: "object" } },
    });
  });

  test("sets stream true only for streaming requests", () => {
    expect(buildBody(anthropicRequest(), true).stream).toBe(true);
    expect(buildBody(anthropicRequest()).stream).toBe(false);
  });
});

describe("anthropicAdapter parseResponse blocks", () => {
  test("parses thinking, text and tool_use blocks with summed input usage", () => {
    const json = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-up-2026",
      content: [
        { type: "thinking", thinking: "thinking", signature: "sig" },
        { type: "text", text: "Hi!" },
        { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "Tokyo" } },
      ],
      stop_reason: "tool_use",
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        output_tokens_details: { thinking_tokens: 10 },
      },
    };
    expect(anthropicAdapter.parseResponse(json, target)).toEqual({
      id: "msg_1",
      model: "claude-up-2026",
      content: [
        { type: "reasoning", text: "thinking", opaque: { anthropic: { signature: "sig" } } },
        { type: "text", text: "Hi!" },
        { type: "tool_call", id: "toolu_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
      ],
      finishReason: "tool_calls",
      usage: {
        inputTokens: 150,
        outputTokens: 50,
        totalTokens: 200,
        cachedInputTokens: 30,
        cacheWriteTokens: 20,
        reasoningTokens: 10,
      },
    });
  });
});

describe("anthropicAdapter parseResponse finish and usage", () => {
  test("parses redacted thinking and omits a missing model", () => {
    const json = {
      content: [
        { type: "redacted_thinking", data: "opaque" },
        { type: "text", text: "answer" },
      ],
      stop_reason: "end_turn",
    };
    expect(anthropicAdapter.parseResponse(json, target)).toEqual({
      content: [
        { type: "reasoning", text: "", opaque: { anthropic: { redactedData: "opaque" } } },
        { type: "text", text: "answer" },
      ],
      finishReason: "stop",
    });
  });

  test("maps stop reasons", () => {
    const parse = (stopReason: string | undefined, content: unknown[] = []) =>
      anthropicAdapter.parseResponse({ content, stop_reason: stopReason }, target).finishReason;
    expect(parse("end_turn")).toBe("stop");
    expect(parse("stop_sequence")).toBe("stop");
    expect(parse("max_tokens")).toBe("length");
    expect(parse("model_context_window_exceeded")).toBe("length");
    expect(parse("tool_use")).toBe("tool_calls");
    expect(parse("refusal")).toBe("content_filter");
    expect(parse("pause_turn")).toBe("other");
    expect(parse(undefined)).toBe("stop");
    expect(parse(undefined, [{ type: "tool_use", id: "toolu_1", name: "f", input: {} }])).toBe(
      "tool_calls",
    );
  });

  test("maps usage with and without cache tokens", () => {
    const usage = (value: unknown) =>
      anthropicAdapter.parseResponse({ content: [], usage: value }, target).usage;
    expect(usage({ input_tokens: 10, output_tokens: 5 })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    expect(usage({ output_tokens: 5 })).toEqual({ outputTokens: 5 });
    expect(usage({})).toBeUndefined();
    expect(usage(undefined)).toBeUndefined();
  });
});

describe("anthropicAdapter parseResponse errors", () => {
  test("rejects malformed bodies with a 502 GatewayError", () => {
    const error = errorOf(() => anthropicAdapter.parseResponse(null, target));
    expect(error.status).toBe(502);
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("upstream_invalid_response");
    expect(error.message).toBe("[anthropic] Invalid Messages response: body is not a JSON object");
    const missingContent = errorOf(() => anthropicAdapter.parseResponse({}, target));
    expect(missingContent.status).toBe(502);
    expect(missingContent.message).toContain("missing content array");
  });

  test("maps error envelopes to GatewayErrors", () => {
    const error = errorOf(() =>
      anthropicAdapter.parseResponse(
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        target,
      ),
    );
    expect(error.status).toBe(503);
    expect(error.type).toBe("server_error");
    expect(error.message).toBe("[anthropic] Overloaded");
  });
});

describe("anthropicAdapter parseStream text and tool calls", () => {
  test("parses text, tool_use blocks and cumulative usage", async () => {
    const events = await parseStream([
      eventFrame("message_start", {
        message: {
          id: "msg_1",
          model: "claude-up-2026",
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      }),
      eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      eventFrame("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "Hi" },
      }),
      eventFrame("content_block_stop", { index: 0 }),
      eventFrame("content_block_start", {
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} },
      }),
      eventFrame("content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"city":' },
      }),
      eventFrame("content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: '"Tokyo"}' },
      }),
      eventFrame("content_block_stop", { index: 1 }),
      eventFrame("message_delta", {
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 20 },
      }),
      eventFrame("message_stop", {}),
    ]);
    expect(events).toEqual([
      { type: "start", id: "msg_1", model: "claude-up-2026" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } },
      { type: "text_delta", text: "Hi" },
      { type: "tool_call_start", index: 0, id: "toolu_1", name: "get_weather" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"city":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"Tokyo"}' },
      { type: "tool_call_end", index: 0 },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
      {
        type: "finish",
        finishReason: "tool_calls",
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      },
    ]);
  });
});

describe("anthropicAdapter parseStream thinking and EOF", () => {
  test("maps thinking deltas and ignores signature and ping events", async () => {
    const events = await parseStream([
      eventFrame("message_start", {
        message: { id: "msg_1", model: "claude-up-2026", usage: { input_tokens: 10 } },
      }),
      eventFrame("ping", {}),
      eventFrame("content_block_start", {
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      eventFrame("content_block_delta", {
        index: 0,
        delta: { type: "thinking_delta", thinking: "think" },
      }),
      eventFrame("content_block_delta", {
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      }),
      eventFrame("content_block_stop", { index: 0 }),
      eventFrame("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
      eventFrame("content_block_delta", {
        index: 1,
        delta: { type: "text_delta", text: "answer" },
      }),
      eventFrame("content_block_stop", { index: 1 }),
      eventFrame("message_delta", {
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      }),
      eventFrame("message_stop", {}),
    ]);
    expect(events).toEqual([
      { type: "start", id: "msg_1", model: "claude-up-2026" },
      { type: "usage", usage: { inputTokens: 10 } },
      { type: "reasoning_delta", text: "think" },
      { type: "text_delta", text: "answer" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    ]);
  });

  test("emits finish at EOF when message_stop is missing", async () => {
    const events = await parseStream([
      eventFrame("message_start", { message: { id: "msg_1", model: "claude-up-2026" } }),
      eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      eventFrame("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "hi" },
      }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "msg_1", model: "claude-up-2026" },
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop" },
    ]);
  });

  test("auto-starts from the target model when message_start is missing", async () => {
    const events = await parseStream([
      eventFrame("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "hi" },
      }),
    ]);
    expect(events[0]).toEqual({ type: "start" });
    expect(events.at(-1)).toEqual({ type: "finish", finishReason: "stop" });
  });
});

describe("anthropicAdapter parseStream errors", () => {
  test("emits an error event and stops without finish on error events", async () => {
    const events = await parseStream([
      eventFrame("message_start", { message: { id: "msg_1", model: "claude-up-2026" } }),
      eventFrame("error", { error: { type: "overloaded_error", message: "Overloaded" } }),
    ]);
    expect(events).toHaveLength(2);
    const errorEvent = events[1];
    expect(errorEvent?.type).toBe("error");
    if (errorEvent?.type !== "error") throw new Error("expected an error event");
    expect(errorEvent.error.status).toBe(503);
    expect(errorEvent.error.type).toBe("server_error");
    expect(errorEvent.error.message).toBe("[anthropic] Overloaded");
  });
});

describe("anthropicAdapter parseError", () => {
  test("maps Anthropic error envelopes and statuses", () => {
    const rate = anthropicAdapter.parseError(
      429,
      { type: "error", error: { type: "rate_limit_error", message: "Rate limited" } },
      "",
    );
    expect(rate.status).toBe(429);
    expect(rate.type).toBe("rate_limit_error");
    expect(rate.message).toBe("[anthropic] Rate limited");
    expect(rate.code).toBeNull();
    const overloaded = anthropicAdapter.parseError(
      529,
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      "",
    );
    expect(overloaded.status).toBe(503);
    expect(overloaded.type).toBe("server_error");
    expect(overloaded.message).toBe("[anthropic] Overloaded");
    const auth = anthropicAdapter.parseError(
      401,
      { type: "error", error: { type: "authentication_error", message: "bad key" } },
      "",
    );
    expect(auth.status).toBe(401);
    expect(auth.type).toBe("authentication_error");
  });

  test("falls back to raw text when the body is not an error envelope", () => {
    const raw = anthropicAdapter.parseError(500, undefined, "  upstream broke  ");
    expect(raw.status).toBe(500);
    expect(raw.type).toBe("server_error");
    expect(raw.message).toBe("[anthropic] upstream broke");
    const empty = anthropicAdapter.parseError(502, {}, "");
    expect(empty.message).toBe("[anthropic] Upstream returned HTTP 502");
    const partial = anthropicAdapter.parseError(
      400,
      { error: { type: "invalid_request_error" } },
      "bad",
    );
    expect(partial.message).toBe("[anthropic] Upstream returned HTTP 400");
  });
});
