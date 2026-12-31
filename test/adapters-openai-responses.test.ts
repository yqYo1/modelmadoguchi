import { describe, expect, test } from "bun:test";
import { openAIResponsesAdapter } from "../src/adapters/openai-responses";
import { GatewayError } from "../src/errors";
import type { IRRequest, IRStreamEvent } from "../src/ir/types";
import { collectEvents, streamFromChunks } from "./helpers/streams";
import { jsonBody, makeTarget } from "./helpers/adapters";
import { sseFrame } from "./helpers/mock-upstream";

const target = makeTarget("openai-responses", "gpt-up", {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "sk-test",
});

function responsesRequest(overrides: Partial<IRRequest> = {}): IRRequest {
  return {
    model: "gpt-up",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

function buildBody(request: IRRequest, stream = false): Record<string, unknown> {
  return jsonBody(openAIResponsesAdapter.buildRequest(target, request, { stream }).body);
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

function eventFrame(type: string, payload: Record<string, unknown>): string {
  return sseFrame(JSON.stringify({ type, ...payload }), type);
}

async function parseStream(frames: readonly string[]): Promise<IRStreamEvent[]> {
  return await collectEvents(openAIResponsesAdapter.parseStream(streamFromChunks(frames), target));
}

const COMPLETED_USAGE = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

describe("openAIResponsesAdapter buildRequest basics", () => {
  test("builds URL, headers and minimal payload with store false", () => {
    const built = openAIResponsesAdapter.buildRequest(target, responsesRequest(), {
      stream: false,
    });
    expect(built.url).toBe("https://api.openai.com/v1/responses");
    expect(built.headers).toEqual({
      Authorization: "Bearer sk-test",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(jsonBody(built.body)).toEqual({
      model: "gpt-up",
      input: [{ role: "user", content: "hi" }],
      stream: false,
      store: false,
    });
  });

  test("uses the SSE accept header and stream flag", () => {
    const built = openAIResponsesAdapter.buildRequest(target, responsesRequest(), { stream: true });
    expect(built.headers.accept).toBe("text/event-stream");
    expect(jsonBody(built.body).stream).toBe(true);
  });

  test("maps instructions and conversation items", () => {
    const request: IRRequest = {
      model: "gpt-up",
      instructions: "be brief",
      messages: [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", url: "https://example.com/a.png", detail: "low" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "thinking" },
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
    const body = buildBody(request);
    expect(body.instructions).toBe("be brief");
    expect(body.input).toEqual([
      { role: "system", content: "sys" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "look" },
          { type: "input_image", image_url: "https://example.com/a.png", detail: "low" },
        ],
      },
      { role: "assistant", content: "calling" },
      {
        type: "function_call",
        call_id: "call_1",
        name: "get_weather",
        arguments: '{"city":"Tokyo"}',
      },
      { type: "function_call_output", call_id: "call_1", output: "sunny" },
    ]);
  });
});

describe("openAIResponsesAdapter buildRequest tool result parts", () => {
  test("maps tool results with images as input content parts", () => {
    const request: IRRequest = {
      model: "gpt-up",
      messages: [
        {
          role: "tool",
          content: [
            {
              type: "tool_result",
              toolCallId: "call_1",
              content: [
                { type: "text", text: "ok" },
                { type: "image", url: "https://example.com/a.png" },
              ],
            },
          ],
        },
      ],
    };
    expect(buildBody(request).input).toEqual([
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "ok" },
          { type: "input_image", image_url: "https://example.com/a.png" },
        ],
      },
    ]);
  });
});

describe("openAIResponsesAdapter buildRequest tools", () => {
  test("maps flat function tools and named tool_choice", () => {
    const body = buildBody(
      responsesRequest({
        tools: [
          {
            name: "get_weather",
            description: "Get weather",
            parameters: { type: "object" },
            strict: true,
          },
        ],
        toolChoice: { type: "tool", name: "get_weather" },
      }),
    );
    expect(body.tools).toEqual([
      {
        type: "function",
        name: "get_weather",
        description: "Get weather",
        parameters: { type: "object" },
        strict: true,
      },
    ]);
    expect(body.tool_choice).toEqual({ type: "function", name: "get_weather" });
  });

  test("maps string tool_choice values", () => {
    expect(buildBody(responsesRequest({ toolChoice: { type: "auto" } })).tool_choice).toBe("auto");
    expect(buildBody(responsesRequest({ toolChoice: { type: "none" } })).tool_choice).toBe("none");
    expect(buildBody(responsesRequest({ toolChoice: { type: "required" } })).tool_choice).toBe(
      "required",
    );
  });
});

describe("openAIResponsesAdapter buildRequest parameters", () => {
  test("maps generation, reasoning and text options", () => {
    const body = buildBody(
      responsesRequest({
        maxTokens: 256,
        temperature: 0.3,
        topP: 0.8,
        responseFormat: {
          type: "json_schema",
          name: "answer",
          description: "desc",
          schema: { type: "object" },
          strict: true,
        },
        reasoning: { effort: "high" },
        parallelToolCalls: false,
      }),
    );
    expect(body.max_output_tokens).toBe(256);
    expect(body.temperature).toBe(0.3);
    expect(body.top_p).toBe(0.8);
    expect(body.text).toEqual({
      format: {
        type: "json_schema",
        name: "answer",
        description: "desc",
        schema: { type: "object" },
        strict: true,
      },
    });
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(body.parallel_tool_calls).toBe(false);
  });

  test("maps text.format variants and omits empty options", () => {
    expect(buildBody(responsesRequest({ responseFormat: { type: "text" } })).text).toEqual({
      format: { type: "text" },
    });
    expect(buildBody(responsesRequest({ responseFormat: { type: "json_object" } })).text).toEqual({
      format: { type: "json_object" },
    });
    expect(buildBody(responsesRequest({ responseFormat: { type: "json_schema" } })).text).toEqual({
      format: { type: "json_schema", name: "response", schema: { type: "object" } },
    });
    const minimal = buildBody(responsesRequest());
    for (const key of [
      "instructions",
      "tools",
      "tool_choice",
      "max_output_tokens",
      "temperature",
      "top_p",
      "text",
      "reasoning",
      "parallel_tool_calls",
    ]) {
      expect(key in minimal).toBe(false);
    }
  });
});

describe("openAIResponsesAdapter parseResponse content", () => {
  test("parses reasoning, message and function_call output items", () => {
    const json = {
      id: "resp_up",
      object: "response",
      status: "completed",
      model: "gpt-up-2026",
      output: [
        {
          id: "rs_1",
          type: "reasoning",
          summary: [{ type: "summary_text", text: "thinking" }],
          encrypted_content: "enc",
        },
        {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Hello!" }],
        },
        {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Tokyo"}',
        },
      ],
      usage: {
        input_tokens: 139,
        output_tokens: 438,
        total_tokens: 577,
        input_tokens_details: { cached_tokens: 4, cache_write_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 64 },
      },
    };
    expect(openAIResponsesAdapter.parseResponse(json, target)).toEqual({
      id: "resp_up",
      model: "gpt-up-2026",
      content: [
        {
          type: "reasoning",
          text: "thinking",
          opaque: { openaiResponses: { itemId: "rs_1", encryptedContent: "enc" } },
        },
        { type: "text", text: "Hello!" },
        { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
      ],
      finishReason: "tool_calls",
      usage: {
        inputTokens: 139,
        outputTokens: 438,
        totalTokens: 577,
        cachedInputTokens: 4,
        cacheWriteTokens: 2,
        reasoningTokens: 64,
      },
    });
  });

  test("joins reasoning summary and content sections", () => {
    const json = {
      output: [
        {
          type: "reasoning",
          summary: [{ type: "summary_text", text: "summary" }],
          content: [{ type: "reasoning_text", text: "raw" }],
        },
        {
          type: "message",
          content: [
            { type: "output_text", text: "a" },
            { type: "refusal", refusal: "b" },
          ],
        },
      ],
    };
    expect(openAIResponsesAdapter.parseResponse(json, target)).toEqual({
      content: [
        { type: "reasoning", text: "summary\nraw" },
        { type: "text", text: "ab" },
      ],
      finishReason: "stop",
    });
  });
});

describe("openAIResponsesAdapter parseResponse empty output", () => {
  test("handles an empty output array", () => {
    expect(openAIResponsesAdapter.parseResponse({ output: [] }, target)).toEqual({
      content: [],
      finishReason: "stop",
    });
  });
});

describe("openAIResponsesAdapter parseResponse finish reasons", () => {
  test("derives finish reasons from status and incomplete details", () => {
    const parse = (json: Record<string, unknown>) =>
      openAIResponsesAdapter.parseResponse(json, target).finishReason;
    expect(parse({ status: "completed", output: [] })).toBe("stop");
    expect(
      parse({
        status: "completed",
        output: [{ type: "function_call", call_id: "call_1", name: "f", arguments: "{}" }],
      }),
    ).toBe("tool_calls");
    expect(
      parse({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      }),
    ).toBe("length");
    expect(
      parse({
        status: "incomplete",
        incomplete_details: { reason: "content_filter" },
        output: [],
      }),
    ).toBe("content_filter");
    expect(
      parse({
        status: "incomplete",
        incomplete_details: { reason: "max_messages" },
        output: [],
      }),
    ).toBe("other");
    expect(parse({ status: "cancelled", output: [] })).toBe("other");
  });
});

describe("openAIResponsesAdapter parseResponse errors", () => {
  test("maps failed responses to GatewayErrors", () => {
    const withError = errorOf(() =>
      openAIResponsesAdapter.parseResponse(
        { status: "failed", error: { code: "server_error", message: "boom" } },
        target,
      ),
    );
    expect(withError.status).toBe(502);
    expect(withError.type).toBe("server_error");
    expect(withError.code).toBe("server_error");
    expect(withError.message).toBe("[openai] boom");
    const withoutError = errorOf(() =>
      openAIResponsesAdapter.parseResponse({ status: "failed" }, target),
    );
    expect(withoutError.status).toBe(502);
    expect(withoutError.code).toBe("response_failed");
    expect(withoutError.message).toBe("[openai] Response failed");
  });

  test("rejects malformed payloads and error envelopes", () => {
    for (const payload of [null, {}, { status: "completed" }]) {
      const error = errorOf(() => openAIResponsesAdapter.parseResponse(payload, target));
      expect(error.status).toBe(502);
      expect(error.message.startsWith("[openai]")).toBe(true);
    }
    const envelope = errorOf(() =>
      openAIResponsesAdapter.parseResponse(
        { error: { message: "upstream boom", type: "rate_limit_error", code: "slow" } },
        target,
      ),
    );
    expect(envelope.status).toBe(502);
    expect(envelope.type).toBe("rate_limit_error");
    expect(envelope.code).toBe("slow");
    expect(envelope.message).toBe("[openai] upstream boom");
  });
});

describe("openAIResponsesAdapter parseStream text", () => {
  test("streams text deltas and completes with usage", async () => {
    const events = await parseStream([
      eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up-2026" } }),
      eventFrame("response.output_text.delta", { delta: "Hel" }),
      eventFrame("response.output_text.delta", { delta: "lo" }),
      eventFrame("response.completed", {
        response: {
          id: "resp_up",
          model: "gpt-up-2026",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: "Hello" }] }],
          usage: COMPLETED_USAGE,
        },
      }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_up", model: "gpt-up-2026" },
      { type: "text_delta", text: "Hel" },
      { type: "text_delta", text: "lo" },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    ]);
  });

  test("streams reasoning summary and reasoning text deltas", async () => {
    const events = await parseStream([
      eventFrame("response.reasoning_summary_text.delta", { delta: "think" }),
      eventFrame("response.reasoning_text.delta", { delta: " more" }),
      eventFrame("response.output_text.delta", { delta: "answer" }),
      eventFrame("response.completed", { response: { status: "completed", output: [] } }),
    ]);
    expect(events).toEqual([
      { type: "start" },
      { type: "reasoning_delta", text: "think" },
      { type: "reasoning_delta", text: " more" },
      { type: "text_delta", text: "answer" },
      { type: "finish", finishReason: "stop" },
    ]);
  });
});

describe("openAIResponsesAdapter parseStream function calls", () => {
  test("streams function call item events", async () => {
    const events = await parseStream([
      eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
      eventFrame("response.output_item.added", {
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: "",
        },
      }),
      eventFrame("response.function_call_arguments.delta", {
        item_id: "fc_1",
        output_index: 0,
        delta: '{"city":',
      }),
      eventFrame("response.function_call_arguments.delta", {
        item_id: "fc_1",
        output_index: 0,
        delta: '"Tokyo"}',
      }),
      eventFrame("response.output_item.done", {
        output_index: 0,
        item: {
          id: "fc_1",
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Tokyo"}',
        },
      }),
      eventFrame("response.completed", {
        response: {
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "call_1",
              name: "get_weather",
              arguments: '{"city":"Tokyo"}',
            },
          ],
          usage: COMPLETED_USAGE,
        },
      }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_up", model: "gpt-up" },
      { type: "tool_call_start", index: 0, id: "call_1", name: "get_weather" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"city":' },
      { type: "tool_call_delta", index: 0, argumentsDelta: '"Tokyo"}' },
      { type: "tool_call_end", index: 0 },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      {
        type: "finish",
        finishReason: "tool_calls",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    ]);
  });

  test("falls back to final response output when no content events arrived", async () => {
    const events = await parseStream([
      eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
      eventFrame("response.completed", {
        response: {
          status: "completed",
          output: [
            { type: "message", content: [{ type: "output_text", text: "Hi" }] },
            { type: "function_call", call_id: "call_1", name: "f", arguments: '{"a":1}' },
          ],
          usage: COMPLETED_USAGE,
        },
      }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_up", model: "gpt-up" },
      { type: "text_delta", text: "Hi" },
      { type: "tool_call_start", index: 0, id: "call_1", name: "f" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"a":1}' },
      { type: "tool_call_end", index: 0 },
      { type: "usage", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
      {
        type: "finish",
        finishReason: "tool_calls",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
    ]);
  });
});

describe("openAIResponsesAdapter parseStream terminal states", () => {
  test("maps response.incomplete reasons to finish reasons", async () => {
    const parseIncomplete = (reason: string) =>
      parseStream([
        eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
        eventFrame("response.incomplete", {
          response: {
            status: "incomplete",
            incomplete_details: { reason },
            output: [{ type: "message", content: [{ type: "output_text", text: "partial" }] }],
          },
        }),
      ]);
    const length = await parseIncomplete("max_output_tokens");
    expect(length).toEqual([
      { type: "start", id: "resp_up", model: "gpt-up" },
      { type: "text_delta", text: "partial" },
      { type: "finish", finishReason: "length" },
    ]);
    const filtered = await parseIncomplete("content_filter");
    expect(filtered.at(-1)).toEqual({ type: "finish", finishReason: "content_filter" });
  });

  test("emits finish at EOF without a terminal event", async () => {
    const events = await parseStream([
      eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
      eventFrame("response.output_text.delta", { delta: "hi" }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_up", model: "gpt-up" },
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop" },
    ]);
  });
});

describe("openAIResponsesAdapter parseStream errors", () => {
  test("emits an error event for response.failed", async () => {
    const events = await parseStream([
      eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
      eventFrame("response.failed", {
        response: { error: { code: "server_error", message: "boom" } },
      }),
    ]);
    expect(events).toHaveLength(2);
    const errorEvent = events[1];
    expect(errorEvent?.type).toBe("error");
    if (errorEvent?.type !== "error") throw new Error("expected an error event");
    expect(errorEvent.error.status).toBe(502);
    expect(errorEvent.error.code).toBe("server_error");
    expect(errorEvent.error.message).toBe("[openai] boom");
  });

  test("emits an error event for named error events", async () => {
    const events = await parseStream([
      eventFrame("error", {
        code: "rate_limit_exceeded",
        message: "slow down",
        param: "model",
      }),
    ]);
    expect(events).toHaveLength(1);
    const errorEvent = events[0];
    expect(errorEvent?.type).toBe("error");
    if (errorEvent?.type !== "error") throw new Error("expected an error event");
    expect(errorEvent.error.status).toBe(502);
    expect(errorEvent.error.type).toBe("server_error");
    expect(errorEvent.error.code).toBe("rate_limit_exceeded");
    expect(errorEvent.error.param).toBe("model");
    expect(errorEvent.error.message).toBe("[openai] slow down");
  });

  test("emits an error event for invalid JSON data", async () => {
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

describe("openAIResponsesAdapter parseError", () => {
  test("maps OpenAI error envelopes preserving status and type", () => {
    const error = openAIResponsesAdapter.parseError(
      400,
      {
        error: {
          message: "bad request",
          type: "invalid_request_error",
          param: "input",
          code: null,
        },
      },
      "",
    );
    expect(error.status).toBe(400);
    expect(error.type).toBe("invalid_request_error");
    expect(error.param).toBe("input");
    expect(error.code).toBeNull();
    expect(error.message).toBe("[openai] bad request");
  });

  test("falls back to raw text for non-JSON bodies", () => {
    const error = openAIResponsesAdapter.parseError(500, undefined, "internal oops");
    expect(error.status).toBe(500);
    expect(error.type).toBe("server_error");
    expect(error.message).toBe("[openai] internal oops");
  });
});
