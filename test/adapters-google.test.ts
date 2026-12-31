import { describe, expect, test } from "bun:test";
import { googleAdapter } from "../src/adapters/google";
import { GatewayError } from "../src/errors";
import type { IRRequest, IRStreamEvent } from "../src/ir/types";
import type { ResolvedTarget } from "../src/routing/types";
import { collectEvents, streamFromChunks } from "./helpers/streams";
import { jsonBody, makeTarget } from "./helpers/adapters";
import { sseFrame } from "./helpers/mock-upstream";

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const target = makeTarget("google", "gemini-up", {
  baseUrl: BASE_URL,
  apiKey: "goog-key",
  headers: { "x-org": "acme" },
});

function googleRequest(overrides: Partial<IRRequest> = {}): IRRequest {
  return {
    model: "gemini-up",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

function buildBody(
  request: IRRequest,
  stream = false,
  resolved: ResolvedTarget = target,
): Record<string, unknown> {
  return jsonBody(googleAdapter.buildRequest(resolved, request, { stream }).body);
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

function dataFrame(payload: Record<string, unknown>): string {
  return sseFrame(JSON.stringify(payload));
}

async function parseStream(frames: readonly string[]): Promise<IRStreamEvent[]> {
  return await collectEvents(googleAdapter.parseStream(streamFromChunks(frames), target));
}

describe("googleAdapter buildRequest URL and headers", () => {
  test("builds generateContent and streamGenerateContent URLs", () => {
    const plain = googleAdapter.buildRequest(target, googleRequest(), { stream: false });
    expect(plain.url).toBe(`${BASE_URL}/models/gemini-up:generateContent`);
    const streaming = googleAdapter.buildRequest(target, googleRequest(), { stream: true });
    expect(streaming.url).toBe(`${BASE_URL}/models/gemini-up:streamGenerateContent?alt=sse`);
  });

  test("strips a leading models/ prefix, trims base URL slashes and encodes the model segment", () => {
    const prefixed = googleAdapter.buildRequest(
      target,
      googleRequest({ model: "models/gemini-up" }),
      { stream: false },
    );
    expect(prefixed.url).toBe(`${BASE_URL}/models/gemini-up:generateContent`);
    const slashed = googleAdapter.buildRequest(target, googleRequest({ model: "org/gemini-up" }), {
      stream: false,
    });
    expect(slashed.url).toBe(`${BASE_URL}/models/org%2Fgemini-up:generateContent`);
    const trimmed = makeTarget("google", "gemini-up", { baseUrl: `${BASE_URL}/` });
    expect(googleAdapter.buildRequest(trimmed, googleRequest(), { stream: false }).url).toBe(
      `${BASE_URL}/models/gemini-up:generateContent`,
    );
  });

  test("builds x-goog-api-key and content headers", () => {
    const plain = googleAdapter.buildRequest(target, googleRequest(), { stream: false });
    expect(plain.headers).toEqual({
      "x-org": "acme",
      "x-goog-api-key": "goog-key",
      "content-type": "application/json",
      accept: "application/json",
    });
    const streaming = googleAdapter.buildRequest(target, googleRequest(), { stream: true });
    expect(streaming.headers.accept).toBe("text/event-stream");
  });

  test("omits x-goog-api-key when no API key is configured", () => {
    const keyless = makeTarget("google", "gemini-up", { baseUrl: BASE_URL });
    const built = googleAdapter.buildRequest(keyless, googleRequest(), { stream: false });
    expect("x-goog-api-key" in built.headers).toBe(false);
  });
});

describe("googleAdapter buildRequest minimal payload", () => {
  test("builds contents with user text and no optional sections", () => {
    expect(buildBody(googleRequest())).toEqual({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    });
  });

  test("collects instructions and system messages into systemInstruction", () => {
    const body = buildBody(
      googleRequest({
        instructions: "be brief",
        messages: [
          { role: "system", content: [{ type: "text", text: "sys" }] },
          { role: "user", content: [{ type: "text", text: "hi" }] },
        ],
      }),
    );
    expect(body.systemInstruction).toEqual({ parts: [{ text: "be brief\n\nsys" }] });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
  });
});

describe("googleAdapter buildRequest content parts", () => {
  test("maps user text and inline or file images", () => {
    const body = buildBody(
      googleRequest({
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
    expect(body.contents).toEqual([
      {
        role: "user",
        parts: [
          { text: "look" },
          { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
          { fileData: { mimeType: "image/png", fileUri: "https://example.com/b.png" } },
        ],
      },
    ]);
  });

  test("maps assistant text, signed thoughts and function calls", () => {
    const body = buildBody(
      googleRequest({
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "calling" },
              {
                type: "reasoning",
                text: "thinking",
                opaque: { google: { thoughtSignature: "sig" } },
              },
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
    expect(body.contents).toEqual([
      {
        role: "model",
        parts: [
          { text: "calling" },
          { text: "thinking", thought: true, thoughtSignature: "sig" },
          { functionCall: { name: "get_weather", args: { city: "Tokyo" }, id: "call_1" } },
        ],
      },
    ]);
  });

  test("drops unsigned reasoning parts", () => {
    const body = buildBody(
      googleRequest({
        messages: [
          {
            role: "assistant",
            content: [
              { type: "reasoning", text: "unsigned" },
              { type: "text", text: "answer" },
            ],
          },
        ],
      }),
    );
    expect(body.contents).toEqual([{ role: "model", parts: [{ text: "answer" }] }]);
  });
});

describe("googleAdapter buildRequest tool results and merging", () => {
  test("maps tool results to functionResponse with looked-up names", () => {
    const body = buildBody(
      googleRequest({
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_call", id: "call_1", name: "get_weather", arguments: "{}" }],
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
          { role: "user", content: [{ type: "text", text: "more" }] },
        ],
      }),
    );
    expect(body.contents).toEqual([
      {
        role: "model",
        parts: [{ functionCall: { name: "get_weather", args: {}, id: "call_1" } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: { name: "get_weather", response: { result: "sunny" }, id: "call_1" },
          },
          { text: "more" },
        ],
      },
    ]);
  });
});

describe("googleAdapter buildRequest tool result objects", () => {
  test("passes JSON object tool results through and prefers explicit names", () => {
    const body = buildBody(
      googleRequest({
        messages: [
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "call_9",
                name: "explicit_name",
                content: [{ type: "text", text: '{"temperature":21}' }],
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool_result",
                toolCallId: "unknown_id",
                content: [{ type: "text", text: "plain" }],
              },
            ],
          },
        ],
      }),
    );
    expect(body.contents).toEqual([
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "explicit_name",
              response: { temperature: 21 },
              id: "call_9",
            },
          },
          {
            functionResponse: {
              name: "unknown_function",
              response: { result: "plain" },
              id: "unknown_id",
            },
          },
        ],
      },
    ]);
  });

  test("merges consecutive same-role contents", () => {
    const body = buildBody(
      googleRequest({
        messages: [
          { role: "user", content: [{ type: "text", text: "a" }] },
          { role: "user", content: [{ type: "text", text: "b" }] },
          { role: "assistant", content: [{ type: "text", text: "c" }] },
          { role: "assistant", content: [{ type: "text", text: "d" }] },
        ],
      }),
    );
    expect(body.contents).toEqual([
      {
        role: "user",
        parts: [{ text: "a" }, { text: "b" }],
      },
      {
        role: "model",
        parts: [{ text: "c" }, { text: "d" }],
      },
    ]);
  });
});

describe("googleAdapter buildRequest tools", () => {
  test("maps function declarations with parametersJsonSchema", () => {
    const body = buildBody(
      googleRequest({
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
        functionDeclarations: [
          {
            name: "get_weather",
            description: "Get weather",
            parametersJsonSchema: { type: "object", properties: { city: { type: "string" } } },
          },
          { name: "no_params" },
        ],
      },
    ]);
  });

  test("maps toolConfig modes and allowed function names", () => {
    const config = (toolChoice: IRRequest["toolChoice"]) =>
      buildBody(googleRequest({ toolChoice })).toolConfig;
    expect(config({ type: "auto" })).toEqual({ functionCallingConfig: { mode: "AUTO" } });
    expect(config({ type: "none" })).toEqual({ functionCallingConfig: { mode: "NONE" } });
    expect(config({ type: "required" })).toEqual({ functionCallingConfig: { mode: "ANY" } });
    expect(config({ type: "tool", name: "get_weather" })).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] },
    });
  });
});

describe("googleAdapter buildRequest generationConfig", () => {
  test("maps token limits, sampling, stop and response format", () => {
    const body = buildBody(
      googleRequest({
        maxTokens: 128,
        temperature: 0.2,
        topP: 0.9,
        topK: 5,
        stop: ["END"],
        responseFormat: { type: "json_schema", schema: { type: "object" } },
      }),
    );
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 128,
      temperature: 0.2,
      topP: 0.9,
      topK: 5,
      stopSequences: ["END"],
      responseMimeType: "application/json",
      responseJsonSchema: { type: "object" },
    });
    const jsonObject = buildBody(
      googleRequest({ responseFormat: { type: "json_object" } }),
    ).generationConfig;
    expect(jsonObject).toEqual({ responseMimeType: "application/json" });
    expect("generationConfig" in buildBody(googleRequest())).toBe(false);
  });

  test("maps reasoning effort to thinkingConfig levels", () => {
    const thinking = (effort: string) =>
      buildBody(googleRequest({ reasoning: { effort } })).generationConfig;
    expect(thinking("high")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
    });
    expect(thinking("minimal")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "MINIMAL" },
    });
    expect(thinking("xhigh")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" },
    });
    expect(thinking("max")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "XHIGH" },
    });
    expect(thinking("bogus")).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
    });
    expect(thinking("none")).toBeUndefined();
  });
});

describe("googleAdapter parseResponse content and usage", () => {
  test("parses text, thought, functionCall parts and usage", () => {
    const json = {
      candidates: [
        {
          index: 0,
          content: {
            role: "model",
            parts: [
              { text: "Hi!" },
              { thought: true, text: "thinking", thoughtSignature: "sig" },
              { functionCall: { id: "call_1", name: "get_weather", args: { city: "Tokyo" } } },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 8,
        candidatesTokenCount: 62,
        thoughtsTokenCount: 398,
        totalTokenCount: 468,
        cachedContentTokenCount: 0,
      },
      modelVersion: "gemini-up-2026",
      responseId: "resp_1",
    };
    expect(googleAdapter.parseResponse(json, target)).toEqual({
      id: "resp_1",
      model: "gemini-up-2026",
      content: [
        { type: "text", text: "Hi!" },
        { type: "reasoning", text: "thinking", opaque: { google: { thoughtSignature: "sig" } } },
        { type: "tool_call", id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
      ],
      finishReason: "tool_calls",
      usage: {
        inputTokens: 8,
        outputTokens: 460,
        totalTokens: 468,
        cachedInputTokens: 0,
        reasoningTokens: 398,
      },
    });
  });

  test("parses unsigned thoughts and drops empty thought parts", () => {
    const json = {
      candidates: [
        {
          content: {
            parts: [
              { thought: true, text: "plain thought" },
              { thought: true, text: "" },
              { thought: true, text: "", thoughtSignature: "sig" },
              { text: "answer" },
            ],
          },
          finishReason: "STOP",
        },
      ],
    };
    expect(googleAdapter.parseResponse(json, target).content).toEqual([
      { type: "reasoning", text: "plain thought" },
      { type: "reasoning", text: "", opaque: { google: { thoughtSignature: "sig" } } },
      { type: "text", text: "answer" },
    ]);
  });

  test("maps usage fallbacks and omits missing fields", () => {
    const usage = (value: unknown) =>
      googleAdapter.parseResponse(
        { candidates: [{ content: { parts: [] }, finishReason: "STOP" }], usageMetadata: value },
        target,
      ).usage;
    expect(usage({ promptTokenCount: 8, candidatesTokenCount: 2 })).toEqual({
      inputTokens: 8,
      outputTokens: 2,
      totalTokens: 10,
    });
    expect(usage({ promptTokenCount: 8 })).toEqual({ inputTokens: 8 });
    expect(usage({})).toBeUndefined();
    expect(usage(undefined)).toBeUndefined();
  });
});

describe("googleAdapter parseResponse finish reasons", () => {
  test("maps finishReason values and function calls", () => {
    const finish = (finishReason: string | undefined, parts: unknown[] = []) =>
      googleAdapter.parseResponse({ candidates: [{ content: { parts }, finishReason }] }, target)
        .finishReason;
    expect(finish("STOP")).toBe("stop");
    expect(finish("MAX_TOKENS")).toBe("length");
    expect(finish("SAFETY")).toBe("content_filter");
    expect(finish("RECITATION")).toBe("content_filter");
    expect(finish("BLOCKLIST")).toBe("content_filter");
    expect(finish("PROHIBITED_CONTENT")).toBe("content_filter");
    expect(finish("SPII")).toBe("content_filter");
    expect(finish("OTHER")).toBe("other");
    expect(finish("MALFORMED_FUNCTION_CALL")).toBe("other");
    expect(finish(undefined)).toBe("stop");
    expect(finish("STOP", [{ functionCall: { name: "f", args: {} } }])).toBe("tool_calls");
  });

  test("maps promptFeedback blockReason to content_filter", () => {
    const blocked = googleAdapter.parseResponse(
      { promptFeedback: { blockReason: "SAFETY" } },
      target,
    );
    expect(blocked).toEqual({
      content: [],
      finishReason: "content_filter",
      model: "gemini-up",
    });
  });
});

describe("googleAdapter parseResponse errors", () => {
  test("rejects malformed payloads with 502 GatewayErrors", () => {
    const nonObject = errorOf(() => googleAdapter.parseResponse(null, target));
    expect(nonObject.status).toBe(502);
    expect(nonObject.code).toBe("upstream_invalid_response");
    expect(nonObject.message).toBe(
      "[google] Upstream returned an invalid response body (body is not a JSON object)",
    );
    const missing = errorOf(() => googleAdapter.parseResponse({}, target));
    expect(missing.message).toBe(
      "[google] Upstream returned an invalid response body (missing candidates array)",
    );
    const empty = errorOf(() => googleAdapter.parseResponse({ candidates: [] }, target));
    expect(empty.message).toBe(
      "[google] Upstream returned an invalid response body (candidates array is empty)",
    );
    const badCandidate = errorOf(() => googleAdapter.parseResponse({ candidates: ["x"] }, target));
    expect(badCandidate.message).toContain("candidates[0] is not an object");
  });

  test("maps error envelopes using the integer code and status enum", () => {
    const error = errorOf(() =>
      googleAdapter.parseResponse(
        {
          error: {
            code: 403,
            message: "Permission denied",
            status: "PERMISSION_DENIED",
          },
        },
        target,
      ),
    );
    expect(error.status).toBe(403);
    expect(error.type).toBe("permission_error");
    expect(error.code).toBe("PERMISSION_DENIED");
    expect(error.message).toBe("[google] Permission denied");
  });
});

describe("googleAdapter parseStream text and usage", () => {
  test("parses text chunks and merges usage updates", async () => {
    const events = await parseStream([
      dataFrame({
        responseId: "resp_1",
        modelVersion: "gemini-up-2026",
        candidates: [{ index: 0, content: { role: "model", parts: [{ text: "Hello" }] } }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 },
      }),
      dataFrame({
        responseId: "resp_1",
        modelVersion: "gemini-up-2026",
        candidates: [
          {
            index: 0,
            content: { role: "model", parts: [{ text: " world" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 8,
          candidatesTokenCount: 5,
          thoughtsTokenCount: 2,
          totalTokenCount: 15,
          cachedContentTokenCount: 1,
        },
      }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_1", model: "gemini-up-2026" },
      { type: "text_delta", text: "Hello" },
      { type: "usage", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } },
      { type: "text_delta", text: " world" },
      {
        type: "usage",
        usage: {
          inputTokens: 8,
          outputTokens: 7,
          totalTokens: 15,
          cachedInputTokens: 1,
          reasoningTokens: 2,
        },
      },
      {
        type: "finish",
        finishReason: "stop",
        usage: {
          inputTokens: 8,
          outputTokens: 7,
          totalTokens: 15,
          cachedInputTokens: 1,
          reasoningTokens: 2,
        },
      },
    ]);
  });
});

describe("googleAdapter parseStream function calls and thoughts", () => {
  test("emits whole function call events and maps STOP to tool_calls", async () => {
    const events = await parseStream([
      dataFrame({
        responseId: "resp_1",
        modelVersion: "gemini-up",
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [
                { functionCall: { id: "call_1", name: "get_weather", args: { city: "Tokyo" } } },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
      }),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_1", model: "gemini-up" },
      { type: "tool_call_start", index: 0, id: "call_1", name: "get_weather" },
      { type: "tool_call_delta", index: 0, argumentsDelta: '{"city":"Tokyo"}' },
      { type: "tool_call_end", index: 0 },
      { type: "usage", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
      {
        type: "finish",
        finishReason: "tool_calls",
        usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      },
    ]);
  });

  test("maps thought parts to reasoning_delta", async () => {
    const events = await parseStream([
      dataFrame({
        candidates: [
          {
            content: {
              parts: [{ thought: true, text: "thinking" }, { text: "answer" }],
            },
            finishReason: "STOP",
          },
        ],
      }),
    ]);
    expect(events).toEqual([
      { type: "start", model: "gemini-up" },
      { type: "reasoning_delta", text: "thinking" },
      { type: "text_delta", text: "answer" },
      { type: "finish", finishReason: "stop" },
    ]);
  });
});

describe("googleAdapter parseStream edge cases", () => {
  test("maps promptFeedback blocks to content_filter", async () => {
    const events = await parseStream([dataFrame({ promptFeedback: { blockReason: "SAFETY" } })]);
    expect(events).toEqual([
      { type: "start", model: "gemini-up" },
      { type: "finish", finishReason: "content_filter" },
    ]);
  });

  test("stops at a [DONE] frame and emits finish", async () => {
    const events = await parseStream([
      dataFrame({
        responseId: "resp_1",
        modelVersion: "gemini-up",
        candidates: [{ content: { parts: [{ text: "hi" }] } }],
      }),
      sseFrame("[DONE]"),
    ]);
    expect(events).toEqual([
      { type: "start", id: "resp_1", model: "gemini-up" },
      { type: "text_delta", text: "hi" },
      { type: "finish", finishReason: "stop" },
    ]);
  });

  test("emits an error event for error frames and invalid JSON", async () => {
    const errorEvents = await parseStream([
      dataFrame({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }),
    ]);
    expect(errorEvents).toHaveLength(1);
    const errorEvent = errorEvents[0];
    expect(errorEvent?.type).toBe("error");
    if (errorEvent?.type !== "error") throw new Error("expected an error event");
    expect(errorEvent.error.status).toBe(429);
    expect(errorEvent.error.type).toBe("rate_limit_error");
    expect(errorEvent.error.code).toBe("RESOURCE_EXHAUSTED");
    expect(errorEvent.error.message).toBe("[google] quota");
    const invalid = await parseStream([sseFrame("not json")]);
    expect(invalid).toHaveLength(1);
    const invalidEvent = invalid[0];
    expect(invalidEvent?.type).toBe("error");
    if (invalidEvent?.type !== "error") throw new Error("expected an error event");
    expect(invalidEvent.error.code).toBe("upstream_invalid_stream");
    expect(invalidEvent.error.message).toBe("[google] Invalid JSON in upstream stream");
  });
});

describe("googleAdapter parseError", () => {
  test("maps Google error envelopes with status and code", () => {
    const denied = googleAdapter.parseError(
      403,
      {
        error: {
          code: 403,
          message: "Permission denied",
          status: "PERMISSION_DENIED",
        },
      },
      "",
    );
    expect(denied.status).toBe(403);
    expect(denied.type).toBe("permission_error");
    expect(denied.code).toBe("PERMISSION_DENIED");
    expect(denied.message).toBe("[google] Permission denied");
    const unauthenticated = googleAdapter.parseError(
      400,
      { error: { code: 200, message: "bad key", status: "UNAUTHENTICATED" } },
      "",
    );
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.type).toBe("authentication_error");
    expect(unauthenticated.code).toBe("UNAUTHENTICATED");
    const exhausted = googleAdapter.parseError(
      400,
      { error: { message: "quota", status: "RESOURCE_EXHAUSTED" } },
      "",
    );
    expect(exhausted.status).toBe(429);
    expect(exhausted.type).toBe("rate_limit_error");
  });

  test("falls back to raw text or the HTTP status", () => {
    const raw = googleAdapter.parseError(502, undefined, "  bad gateway  ");
    expect(raw.status).toBe(502);
    expect(raw.type).toBe("server_error");
    expect(raw.message).toBe("[google] bad gateway");
    const noMessage = googleAdapter.parseError(403, { error: { status: "PERMISSION_DENIED" } }, "");
    expect(noMessage.message).toBe("[google] HTTP 403");
    const empty = googleAdapter.parseError(500, {}, "");
    expect(empty.message).toBe("[google] HTTP 500");
  });
});

describe("googleAdapter embeddings", () => {
  test("builds single embedContent requests", () => {
    const embedTarget = makeTarget("google", "models/gemini-embed", {
      baseUrl: BASE_URL,
      apiKey: "goog-key",
    });
    const built = googleAdapter.buildEmbeddingRequest?.(embedTarget, {
      input: ["hello"],
      dimensions: 256,
    });
    expect(built?.url).toBe(`${BASE_URL}/models/gemini-embed:embedContent`);
    expect(built?.headers["x-goog-api-key"]).toBe("goog-key");
    expect(jsonBody(built?.body ?? "")).toEqual({
      content: { parts: [{ text: "hello" }] },
      outputDimensionality: 256,
    });
    const minimal = googleAdapter.buildEmbeddingRequest?.(embedTarget, { input: ["hello"] });
    expect(jsonBody(minimal?.body ?? "")).toEqual({ content: { parts: [{ text: "hello" }] } });
  });

  test("builds batchEmbedContents requests for multiple inputs", () => {
    const embedTarget = makeTarget("google", "gemini-embed", { baseUrl: BASE_URL });
    const built = googleAdapter.buildEmbeddingRequest?.(embedTarget, {
      input: ["a", "b"],
      dimensions: 64,
    });
    expect(built?.url).toBe(`${BASE_URL}/models/gemini-embed:batchEmbedContents`);
    expect(jsonBody(built?.body ?? "")).toEqual({
      requests: [
        {
          model: "models/gemini-embed",
          content: { parts: [{ text: "a" }] },
          outputDimensionality: 64,
        },
        {
          model: "models/gemini-embed",
          content: { parts: [{ text: "b" }] },
          outputDimensionality: 64,
        },
      ],
    });
  });

  test("parses single and batch embedding responses", () => {
    expect(
      googleAdapter.parseEmbeddingResponse?.(
        { embedding: { values: [0.1, 0.2] } },
        { input: ["a"] },
      ),
    ).toEqual({ embeddings: [[0.1, 0.2]] });
    expect(
      googleAdapter.parseEmbeddingResponse?.(
        { embeddings: [{ values: [1] }, { values: [2] }] },
        { input: ["a", "b"] },
      ),
    ).toEqual({ embeddings: [[1], [2]] });
  });

  test("rejects malformed embedding responses", () => {
    const parse = (json: unknown, input: string[]) =>
      errorOf(() => googleAdapter.parseEmbeddingResponse?.(json, { input }));
    expect(parse({}, ["a"]).message).toContain("embedding is missing");
    expect(parse({ embeddings: [] }, ["a", "b"]).message).toContain("expected 2 embeddings");
    expect(parse({ embedding: { values: ["x"] } }, ["a"]).message).toContain("non-numeric value");
    expect(parse(null, ["a"]).message).toBe(
      "[google] Invalid embeddings response: body is not a JSON object",
    );
    expect(
      parse({ error: { code: 400, message: "bad", status: "INVALID_ARGUMENT" } }, ["a"]).status,
    ).toBe(400);
  });
});
