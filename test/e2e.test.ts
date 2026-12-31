import { afterEach, describe, expect, test } from "bun:test";
import { listModelIds } from "../src/routing/resolve";
import {
  ALIASES,
  apiGet,
  apiPost,
  chatChunkContent,
  chatChunkFinish,
  DOWNSTREAM_KEY,
  ERROR_SPECS,
  EXPECTED_CHAT_USAGE,
  EXPECTED_RESPONSES_USAGE,
  EXPECTED_TOOL_CALL_IDS,
  eventFrame,
  expectedUpstreamAuth,
  expectedUpstreamPath,
  FIXED_CREATED,
  fixtureFor,
  openAIResponsesStream,
  outputItems,
  outputText,
  parseEventData,
  recordOf,
  responseJson,
  routingHandler,
  sseEvents,
  startE2E,
  stopE2E,
  toolCallFixture,
  UPSTREAM_KINDS,
  UPSTREAM_MODELS,
  UPSTREAM_TEXT,
} from "./helpers/e2e";
import { jsonResponse, sseFrame, sseResponse } from "./helpers/mock-upstream";

afterEach(() => {
  stopE2E();
});

function responsesJson(text: string, id: string): Response {
  return jsonResponse({
    id,
    object: "response",
    status: "completed",
    model: "gpt-up",
    output: [
      {
        id: `msg_${id}`,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
}

describe("health and models endpoints", () => {
  test("GET /healthz responds without auth", async () => {
    const { app } = startE2E(() => jsonResponse({}));
    const response = await apiGet(app, "/healthz", null);
    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      status: "ok",
      service: "modelmadoguchi",
    });
  });

  test("GET /v1/models requires auth and lists aliases and targets", async () => {
    const { app, config } = startE2E(() => jsonResponse({}));
    const missing = await apiGet(app, "/v1/models", null);
    expect(missing.status).toBe(401);
    expect(await responseJson(missing)).toEqual({
      error: {
        message: "Missing Authorization header. Provide 'Authorization: Bearer <key>'.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_api_key",
      },
    });
    const wrong = await apiGet(app, "/v1/models", "Bearer wrong-key");
    expect(wrong.status).toBe(401);
    expect(recordOf((await responseJson(wrong)).error).message).toBe("Incorrect API key provided.");
    const ok = await apiGet(app, "/v1/models");
    expect(ok.status).toBe(200);
    expect(await responseJson(ok)).toEqual({
      object: "list",
      data: listModelIds(config).map((id) => ({
        id,
        object: "model",
        created: FIXED_CREATED,
        owned_by: "modelmadoguchi",
      })),
    });
  });
});

describe("downstream auth and unknown endpoints", () => {
  test("rejects malformed Authorization headers", async () => {
    const { app } = startE2E(() => jsonResponse({}));
    const basic = await apiGet(app, "/v1/models", "Basic abc");
    expect(basic.status).toBe(401);
    expect(recordOf((await responseJson(basic)).error).message).toBe(
      "Invalid Authorization header. Expected 'Authorization: Bearer <key>'.",
    );
    const empty = await apiGet(app, "/v1/models", "Bearer ");
    expect(empty.status).toBe(401);
    expect(recordOf((await responseJson(empty)).error).code).toBe("invalid_api_key");
    const wrong = await apiGet(app, "/v1/models", "Bearer nope");
    expect(wrong.status).toBe(401);
  });

  test("downstream auth accepts MODELMADOGUCHI_API_KEYS overrides", async () => {
    const { app } = startE2E(() => jsonResponse({}), {
      configEnv: { MODELMADOGUCHI_API_KEYS: "env-key-1, env-key-2" },
    });
    expect((await apiGet(app, "/v1/models", "Bearer env-key-1")).status).toBe(200);
    expect((await apiGet(app, "/v1/models", "Bearer env-key-2")).status).toBe(200);
    expect((await apiGet(app, "/v1/models", `Bearer ${DOWNSTREAM_KEY}`)).status).toBe(401);
  });

  test("returns 404 error envelopes for unknown endpoints", async () => {
    const { app } = startE2E(() => jsonResponse({}));
    const unknownV1 = await apiGet(app, "/v1/does-not-exist");
    expect(unknownV1.status).toBe(404);
    expect(await responseJson(unknownV1)).toEqual({
      error: {
        message: "Unknown endpoint: GET /v1/does-not-exist",
        type: "invalid_request_error",
        param: null,
        code: "not_found",
      },
    });
    const unknownRoot = await apiGet(app, "/nope", null);
    expect(unknownRoot.status).toBe(404);
    expect(recordOf((await responseJson(unknownRoot)).error).code).toBe("not_found");
  });
});

describe("request body and routing errors", () => {
  test("rejects invalid and empty JSON request bodies", async () => {
    const { app } = startE2E(() => jsonResponse({}));
    const invalid = await apiPost(app, "/v1/chat/completions", "not json");
    expect(invalid.status).toBe(400);
    expect(recordOf((await responseJson(invalid)).error).message).toBe(
      "Request body must be valid JSON.",
    );
    const empty = await apiPost(app, "/v1/chat/completions", "");
    expect(empty.status).toBe(400);
    expect(recordOf((await responseJson(empty)).error).message).toBe("Request body must be JSON.");
  });

  test("returns model_not_found before contacting upstream", async () => {
    const { app, mock } = startE2E(() => jsonResponse({}));
    const response = await apiPost(app, "/v1/chat/completions", {
      model: "nope-alias",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(404);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "The model 'nope-alias' does not exist or is not configured in ModelMadoguchi.",
        type: "invalid_request_error",
        param: null,
        code: "model_not_found",
      },
    });
    expect(mock.requests).toHaveLength(0);
  });

  test("returns 500 upstream_api_key_missing when a provider key is unset", async () => {
    const { app, mock } = startE2E(() => jsonResponse({}), { env: {} });
    const response = await apiPost(app, "/v1/chat/completions", {
      model: "chat-alias",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(500);
    expect(await responseJson(response)).toEqual({
      error: {
        message:
          'Upstream API key is not configured: environment variable OA_KEY for provider "oa-chat"',
        type: "server_error",
        param: null,
        code: "upstream_api_key_missing",
      },
    });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("downstream validation errors", () => {
  test("maps downstream validation failures to 400 invalid_request_error", async () => {
    const { app, mock } = startE2E(() => jsonResponse({}));
    const chat = await apiPost(app, "/v1/chat/completions", {
      model: "chat-alias",
      messages: [],
    });
    expect(chat.status).toBe(400);
    expect(recordOf((await responseJson(chat)).error).message).toBe(
      "`messages` is required and must be a non-empty array.",
    );
    const responses = await apiPost(app, "/v1/responses", { input: "hi" });
    expect(responses.status).toBe(400);
    expect(recordOf((await responseJson(responses)).error).message).toBe(
      "model is required and must be a non-empty string",
    );
    const embeddings = await apiPost(app, "/v1/embeddings", {
      model: "embed-alias",
      input: [1, 2],
    });
    expect(embeddings.status).toBe(400);
    expect(recordOf((await responseJson(embeddings)).error).message).toContain(
      "token arrays are not supported",
    );
    expect(mock.requests).toHaveLength(0);
  });
});

for (const kind of UPSTREAM_KINDS) {
  test(`${kind} upstream -> non-streaming /v1/chat/completions`, async () => {
    const { mock, app } = startE2E(() => fixtureFor(kind, false));
    const response = await apiPost(app, "/v1/chat/completions", {
      model: ALIASES[kind],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    const body = await responseJson(response);
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe(ALIASES[kind]);
    expect(String(body.id).startsWith("chatcmpl-")).toBe(true);
    expect(body.created).toBe(FIXED_CREATED);
    expect(body.choices).toEqual([
      {
        index: 0,
        message: { role: "assistant", content: UPSTREAM_TEXT },
        finish_reason: "stop",
      },
    ]);
    expect(body.usage).toEqual(EXPECTED_CHAT_USAGE);
    expect(mock.requests).toHaveLength(1);
    const upstream = mock.requests[0];
    expect(upstream?.method).toBe("POST");
    expect(upstream?.path).toBe(expectedUpstreamPath(kind, false));
    const auth = expectedUpstreamAuth(kind);
    expect(upstream?.headers.get(auth.header)).toBe(auth.value);
    const upstreamBody = recordOf(upstream?.body);
    if (kind === "google") {
      expect(Array.isArray(upstreamBody.contents)).toBe(true);
      expect("stream" in upstreamBody).toBe(false);
    } else {
      expect(upstreamBody.model).toBe(UPSTREAM_MODELS[kind]);
      expect(upstreamBody.stream).toBe(false);
    }
  });

  test(`${kind} upstream -> streaming /v1/chat/completions`, async () => {
    const { mock, app } = startE2E(() => fixtureFor(kind, true));
    const response = await apiPost(app, "/v1/chat/completions", {
      model: ALIASES[kind],
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const events = await sseEvents(response);
    expect(events.at(-1)?.data).toBe("[DONE]");
    const frames = parseEventData(events);
    expect(frames.map((frame) => chatChunkContent(frame.payload)).join("")).toBe(UPSTREAM_TEXT);
    expect(frames.map((frame) => chatChunkFinish(frame.payload))).toContain("stop");
    const usageFrame = frames.find(
      (frame) => Array.isArray(frame.payload.choices) && frame.payload.choices.length === 0,
    );
    expect(usageFrame?.payload.usage).toEqual(EXPECTED_CHAT_USAGE);
    for (const frame of frames) {
      expect(frame.payload.model).toBe(ALIASES[kind]);
      expect(frame.payload.object).toBe("chat.completion.chunk");
      expect(String(frame.payload.id).startsWith("chatcmpl-")).toBe(true);
    }
    const upstream = mock.requests[0];
    expect(upstream?.path).toBe(expectedUpstreamPath(kind, true));
    const upstreamBody = recordOf(upstream?.body);
    if (kind === "google") {
      expect("stream" in upstreamBody).toBe(false);
    } else {
      expect(upstreamBody.stream).toBe(true);
    }
    if (kind === "openai-chat") {
      expect(upstreamBody.stream_options).toEqual({ include_usage: true });
    }
  });

  test(`${kind} upstream -> non-streaming /v1/responses`, async () => {
    const { mock, app } = startE2E(() => fixtureFor(kind, false));
    const response = await apiPost(app, "/v1/responses", {
      model: ALIASES[kind],
      input: "hello",
    });
    expect(response.status).toBe(200);
    const body = await responseJson(response);
    expect(body.object).toBe("response");
    expect(body.status).toBe("completed");
    expect(body.model).toBe(ALIASES[kind]);
    expect(String(body.id).startsWith("resp_")).toBe(true);
    expect(body.error).toBeNull();
    expect(body.incomplete_details).toBeNull();
    expect("output_text" in body).toBe(false);
    expect("previous_response_id" in body).toBe(false);
    expect(outputText(body)).toBe(UPSTREAM_TEXT);
    expect(body.usage).toEqual(EXPECTED_RESPONSES_USAGE);
    const upstream = mock.requests[0];
    expect(upstream?.path).toBe(expectedUpstreamPath(kind, false));
    const upstreamBody = recordOf(upstream?.body);
    if (kind === "openai-responses") {
      expect(upstreamBody.store).toBe(false);
      expect(upstreamBody.input).toEqual([{ role: "user", content: "hello" }]);
    }
    if (kind === "anthropic") {
      expect(upstreamBody.max_tokens).toBe(8192);
      expect(upstreamBody.messages).toEqual([
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ]);
    }
    if (kind === "google") {
      expect(upstreamBody.contents).toEqual([{ role: "user", parts: [{ text: "hello" }] }]);
    }
  });

  test(`${kind} upstream -> streaming /v1/responses`, async () => {
    const { mock, app } = startE2E(() => fixtureFor(kind, true));
    const response = await apiPost(app, "/v1/responses", {
      model: ALIASES[kind],
      input: "hello",
      stream: true,
    });
    expect(response.status).toBe(200);
    const events = await sseEvents(response);
    expect(events.every((event) => event.data !== "[DONE]")).toBe(true);
    const frames = parseEventData(events);
    for (const [index, frame] of frames.entries()) {
      expect(frame.payload.sequence_number).toBe(index);
      expect(frame.payload.type).toBe(frame.event);
    }
    const types = frames.map((frame) => frame.payload.type);
    expect(types[0]).toBe("response.created");
    expect(types).toContain("response.output_item.added");
    expect(types).toContain("response.output_text.delta");
    expect(types.at(-1)).toBe("response.completed");
    const completed = recordOf(frames.at(-1)?.payload.response);
    expect(completed.status).toBe("completed");
    expect(completed.model).toBe(ALIASES[kind]);
    expect(outputText(completed)).toBe(UPSTREAM_TEXT);
    expect(completed.usage).toEqual(EXPECTED_RESPONSES_USAGE);
    const addedMessage = frames.find(
      (frame) =>
        frame.payload.type === "response.output_item.added" &&
        recordOf(frame.payload.item).type === "message",
    );
    const addedId = recordOf(addedMessage?.payload.item).id;
    expect(outputItems(completed)[0]?.id).toBe(addedId);
    const upstream = mock.requests[0];
    expect(upstream?.path).toBe(expectedUpstreamPath(kind, true));
    const upstreamBody = recordOf(upstream?.body);
    if (kind !== "google") expect(upstreamBody.stream).toBe(true);
  });

  test(`${kind} upstream -> tool calls become chat tool_calls`, async () => {
    const { mock, app } = startE2E(() => toolCallFixture(kind));
    const response = await apiPost(app, "/v1/chat/completions", {
      model: ALIASES[kind],
      messages: [{ role: "user", content: "weather?" }],
      tools: [
        {
          type: "function",
          function: { name: "get_weather", parameters: { type: "object" } },
        },
      ],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    });
    expect(response.status).toBe(200);
    const body = await responseJson(response);
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const choice = recordOf(choices[0]);
    expect(choice.finish_reason).toBe("tool_calls");
    const message = recordOf(choice.message);
    expect(message.role).toBe("assistant");
    expect(message.content).toBeNull();
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    expect(toolCalls).toHaveLength(1);
    const call = recordOf(toolCalls[0]);
    expect(call.id).toBe(EXPECTED_TOOL_CALL_IDS[kind]);
    expect(call.type).toBe("function");
    expect(call.function).toEqual({ name: "get_weather", arguments: '{"city":"Tokyo"}' });
    expect(mock.requests[0]?.rawBody).toContain("get_weather");
  });

  test(`${kind} upstream -> upstream errors become OpenAI error envelopes`, async () => {
    const spec = ERROR_SPECS[kind];
    const { mock, app } = startE2E(() => jsonResponse(spec.body, spec.status));
    const response = await apiPost(app, "/v1/chat/completions", {
      model: ALIASES[kind],
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(spec.expected.status);
    expect(await responseJson(response)).toEqual({
      error: {
        message: spec.expected.message,
        type: spec.expected.type,
        param: null,
        code: spec.expected.code,
      },
    });
    expect(mock.requests).toHaveLength(1);
  });
}

test("anthropic upstream: maps tool call history to tool_use and tool_result blocks", async () => {
  const { mock, app } = startE2E(() => fixtureFor("anthropic", false));
  const response = await apiPost(app, "/v1/chat/completions", {
    model: "claude-alias",
    messages: [
      { role: "user", content: "weather?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call.1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Tokyo"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call.1", content: "sunny" },
    ],
  });
  expect(response.status).toBe(200);
  const body = recordOf(mock.requests[0]?.body);
  expect(body.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "weather?" }] },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Tokyo" } }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "sunny" }] },
  ]);
});

test("anthropic upstream: sums cache tokens into prompt_tokens", async () => {
  const { app } = startE2E(() =>
    jsonResponse({
      id: "msg_up",
      type: "message",
      role: "assistant",
      model: "claude-up",
      content: [{ type: "text", text: "hi" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 30,
        output_tokens_details: { thinking_tokens: 10 },
      },
    }),
  );
  const response = await apiPost(app, "/v1/chat/completions", {
    model: "claude-alias",
    messages: [{ role: "user", content: "hi" }],
  });
  const body = await responseJson(response);
  expect(body.usage).toEqual({
    prompt_tokens: 150,
    completion_tokens: 50,
    total_tokens: 200,
    prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 10 },
  });
});

test("google upstream: counts thoughts tokens as completion tokens", async () => {
  const { app } = startE2E(() =>
    jsonResponse({
      candidates: [
        {
          index: 0,
          content: {
            role: "model",
            parts: [{ thought: true, text: "thinking" }, { text: "answer" }],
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
      modelVersion: "gemini-up",
    }),
  );
  const response = await apiPost(app, "/v1/chat/completions", {
    model: "gemini-alias",
    messages: [{ role: "user", content: "hi" }],
  });
  const body = await responseJson(response);
  expect(body.usage).toEqual({
    prompt_tokens: 8,
    completion_tokens: 460,
    total_tokens: 468,
    prompt_tokens_details: { cached_tokens: 0 },
    completion_tokens_details: { reasoning_tokens: 398 },
  });
  expect(body.choices).toEqual([
    {
      index: 0,
      message: { role: "assistant", content: "answer", reasoning_content: "thinking" },
      finish_reason: "stop",
    },
  ]);
});

test("upstream errors map to OpenAI envelopes on /v1/responses", async () => {
  const spec = ERROR_SPECS.anthropic;
  const { app } = startE2E(() => jsonResponse(spec.body, spec.status));
  const response = await apiPost(app, "/v1/responses", { model: "claude-alias", input: "hi" });
  expect(response.status).toBe(spec.expected.status);
  expect(await responseJson(response)).toEqual({
    error: {
      message: spec.expected.message,
      type: spec.expected.type,
      param: null,
      code: spec.expected.code,
    },
  });
});

test("anthropic stream errors emit a chat error frame without [DONE]", async () => {
  const { app } = startE2E(() =>
    sseResponse([
      eventFrame("message_start", {
        message: { id: "msg_up", model: "claude-up", usage: { input_tokens: 10 } },
      }),
      eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      eventFrame("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "partial" },
      }),
      eventFrame("error", { error: { type: "overloaded_error", message: "Overloaded" } }),
    ]),
  );
  const response = await apiPost(app, "/v1/chat/completions", {
    model: "claude-alias",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  expect(response.status).toBe(200);
  const events = await sseEvents(response);
  expect(events.some((event) => event.data === "[DONE]")).toBe(false);
  const frames = parseEventData(events);
  expect(frames.map((frame) => chatChunkContent(frame.payload)).join("")).toBe("partial");
  expect(frames.at(-1)?.payload).toEqual({
    error: { message: "[anthropic] Overloaded", type: "server_error", param: null, code: null },
  });
});

test("openai-responses stream errors emit a Responses error event", async () => {
  const { app } = startE2E(() =>
    sseResponse([
      eventFrame("response.created", { response: { id: "resp_up", model: "gpt-up" } }),
      eventFrame("error", { code: "rate_limit_exceeded", message: "slow down", param: "model" }),
    ]),
  );
  const response = await apiPost(app, "/v1/responses", {
    model: "resp-alias",
    input: "hi",
    stream: true,
  });
  expect(response.status).toBe(200);
  const frames = parseEventData(await sseEvents(response));
  expect(frames.map((frame) => frame.payload.type)).toEqual([
    "response.created",
    "response.in_progress",
    "error",
  ]);
  expect(frames.at(-1)?.event).toBe("error");
  expect(frames.at(-1)?.payload).toEqual({
    type: "error",
    sequence_number: 2,
    code: "rate_limit_exceeded",
    message: "[openai] slow down",
    param: "model",
  });
});

test("google stream error frames emit a chat error frame", async () => {
  const { app } = startE2E(() =>
    sseResponse([
      sseFrame(
        JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }),
      ),
    ]),
  );
  const response = await apiPost(app, "/v1/chat/completions", {
    model: "gemini-alias",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  });
  expect(response.status).toBe(200);
  const frames = parseEventData(await sseEvents(response));
  expect(frames).toHaveLength(1);
  expect(frames[0]?.payload).toEqual({
    error: {
      message: "[google] quota",
      type: "rate_limit_error",
      param: null,
      code: "RESOURCE_EXHAUSTED",
    },
  });
});

describe("embeddings: openai-chat upstream", () => {
  test("openai-chat upstream returns sorted vectors with usage", async () => {
    const { mock, app } = startE2E(() =>
      jsonResponse({
        object: "list",
        data: [
          { index: 1, embedding: [0.3, 0.4] },
          { index: 0, embedding: [0.1, 0.2] },
        ],
        model: "text-embedding-3-small",
        usage: { prompt_tokens: 5, total_tokens: 5 },
      }),
    );
    const response = await apiPost(app, "/v1/embeddings", {
      model: "embed-alias",
      input: ["a", "b"],
    });
    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      object: "list",
      data: [
        { object: "embedding", index: 0, embedding: [0.1, 0.2] },
        { object: "embedding", index: 1, embedding: [0.3, 0.4] },
      ],
      model: "embed-alias",
      usage: { prompt_tokens: 5, total_tokens: 5 },
    });
    const upstream = mock.requests[0];
    expect(upstream?.path).toBe("/openai/v1/embeddings");
    expect(recordOf(upstream?.body)).toEqual({
      model: "text-embedding-3-small",
      input: ["a", "b"],
    });
  });
});

describe("embeddings: google upstream", () => {
  test("google upstream supports single and batch inputs", async () => {
    const { mock, app } = startE2E(
      routingHandler({
        "/google/v1beta/models/gemini-embed:embedContent": () =>
          jsonResponse({ embedding: { values: [0.5, 0.6] } }),
        "/google/v1beta/models/gemini-embed:batchEmbedContents": () =>
          jsonResponse({ embeddings: [{ values: [1] }, { values: [2] }] }),
      }),
    );
    const single = await apiPost(app, "/v1/embeddings", {
      model: "gemini-embed-alias",
      input: "hello",
    });
    expect(single.status).toBe(200);
    expect(await responseJson(single)).toEqual({
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: [0.5, 0.6] }],
      model: "gemini-embed-alias",
      usage: { prompt_tokens: 0, total_tokens: 0 },
    });
    const batch = await apiPost(app, "/v1/embeddings", {
      model: "gemini-embed-alias",
      input: ["a", "b"],
    });
    expect(batch.status).toBe(200);
    expect(recordOf(await responseJson(batch)).data).toEqual([
      { object: "embedding", index: 0, embedding: [1] },
      { object: "embedding", index: 1, embedding: [2] },
    ]);
    expect(mock.requests.map((request) => request.path)).toEqual([
      "/google/v1beta/models/gemini-embed:embedContent",
      "/google/v1beta/models/gemini-embed:batchEmbedContents",
    ]);
    expect(recordOf(mock.requests[0]?.body)).toEqual({
      content: { parts: [{ text: "hello" }] },
    });
    expect(recordOf(mock.requests[1]?.body)).toEqual({
      requests: [
        { model: "models/gemini-embed", content: { parts: [{ text: "a" }] } },
        { model: "models/gemini-embed", content: { parts: [{ text: "b" }] } },
      ],
    });
  });
});

describe("embeddings: errors", () => {
  test("anthropic upstream is rejected with 400 unsupported_operation", async () => {
    const { app, mock } = startE2E(() => jsonResponse({}));
    const response = await apiPost(app, "/v1/embeddings", {
      model: "claude-alias",
      input: "hello",
    });
    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: {
        message: 'Provider "claude" (anthropic) does not support embeddings.',
        type: "invalid_request_error",
        param: null,
        code: "unsupported_operation",
      },
    });
    expect(mock.requests).toHaveLength(0);
  });

  test("maps upstream embedding errors to OpenAI error envelopes", async () => {
    const { app } = startE2E(() =>
      jsonResponse(
        { error: { message: "bad embedding model", type: "invalid_request_error", code: "model" } },
        400,
      ),
    );
    const response = await apiPost(app, "/v1/embeddings", {
      model: "embed-alias",
      input: "hello",
    });
    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "[openai] bad embedding model",
        type: "invalid_request_error",
        param: null,
        code: "model",
      },
    });
  });
});

describe("responses state: previous_response_id", () => {
  test("previous_response_id carries conversation state across turns", async () => {
    let call = 0;
    const { mock, app } = startE2E(() => {
      call += 1;
      return call === 1
        ? responsesJson("first answer", "resp_up_1")
        : responsesJson("second answer", "resp_up_2");
    });
    const first = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "first",
      instructions: "be brief",
    });
    expect(first.status).toBe(200);
    const firstBody = await responseJson(first);
    const firstId = firstBody.id;
    expect(typeof firstId).toBe("string");
    if (typeof firstId !== "string") throw new Error("missing response id");
    expect(outputText(firstBody)).toBe("first answer");
    expect("previous_response_id" in firstBody).toBe(false);
    const firstUpstream = recordOf(mock.requests[0]?.body);
    expect(firstUpstream.instructions).toBe("be brief");
    expect(firstUpstream.input).toEqual([{ role: "user", content: "first" }]);
    const second = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "second",
      previous_response_id: firstId,
    });
    expect(second.status).toBe(200);
    const secondBody = await responseJson(second);
    expect(secondBody.previous_response_id).toBe(firstId);
    expect(outputText(secondBody)).toBe("second answer");
    const secondUpstream = recordOf(mock.requests[1]?.body);
    expect(secondUpstream.input).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second" },
    ]);
    expect("instructions" in secondUpstream).toBe(false);
  });
});

describe("responses state: store false", () => {
  test("store false is not persisted and unknown ids return 400", async () => {
    const { mock, app } = startE2E(() => responsesJson("ephemeral answer", "resp_up"));
    const ephemeral = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "ephemeral",
      store: false,
    });
    expect(ephemeral.status).toBe(200);
    const ephemeralBody = await responseJson(ephemeral);
    const id = ephemeralBody.id;
    expect(typeof id).toBe("string");
    if (typeof id !== "string") throw new Error("missing response id");
    const followUp = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "next",
      previous_response_id: id,
    });
    expect(followUp.status).toBe(400);
    expect(await responseJson(followUp)).toEqual({
      error: {
        message: `Previous response with id '${id}' was not found.`,
        type: "invalid_request_error",
        param: "previous_response_id",
        code: "previous_response_not_found",
      },
    });
    expect(mock.requests).toHaveLength(1);
    const unknown = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "next",
      previous_response_id: "resp_missing",
    });
    expect(unknown.status).toBe(400);
    expect(recordOf((await responseJson(unknown)).error).code).toBe("previous_response_not_found");
  });
});

describe("responses state: streaming storage", () => {
  test("streaming responses are stored for later turns", async () => {
    const { mock, app } = startE2E((request) => {
      const body = recordOf(request.body);
      return body.stream === true
        ? openAIResponsesStream(UPSTREAM_TEXT)
        : responsesJson("follow-up answer", "resp_up_2");
    });
    const first = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "streamed",
      stream: true,
    });
    expect(first.status).toBe(200);
    const frames = parseEventData(await sseEvents(first));
    const completed = recordOf(frames.at(-1)?.payload.response);
    const firstId = completed.id;
    expect(typeof firstId).toBe("string");
    if (typeof firstId !== "string") throw new Error("missing response id");
    const second = await apiPost(app, "/v1/responses", {
      model: "resp-alias",
      input: "follow-up",
      previous_response_id: firstId,
    });
    expect(second.status).toBe(200);
    expect(outputText(await responseJson(second))).toBe("follow-up answer");
    const secondUpstream = recordOf(mock.requests[1]?.body);
    expect(secondUpstream.input).toEqual([
      { role: "user", content: "streamed" },
      { role: "assistant", content: UPSTREAM_TEXT },
      { role: "user", content: "follow-up" },
    ]);
  });
});
