import { afterEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { createApp } from "../src/app";
import { type Config, parseConfig } from "../src/config/schema";
import { ROUTING_CATALOG_TTL_MS } from "../src/routing/catalog";
import { isRecord } from "../src/util/json";
import {
  apiGet,
  apiPost,
  DOWNSTREAM_KEY,
  FIXED_NOW_MS,
  recordOf,
  responseJson,
} from "./helpers/e2e";
import {
  jsonResponse,
  type MockHandler,
  type MockServer,
  type RecordedRequest,
  sseFrame,
  sseResponse,
  startMockServer,
} from "./helpers/mock-upstream";

const ENV: Readonly<Record<string, string>> = { GO_KEY: "go-secret" };
const running: MockServer[] = [];

afterEach(() => {
  for (const server of running.splice(0)) server.stop();
});

interface AutoE2E {
  server: MockServer;
  app: Hono;
  config: Config;
}

function buildConfig(baseUrl: string): Config {
  const result = parseConfig(
    {
      auth: { api_keys: [DOWNSTREAM_KEY] },
      providers: {
        go: {
          kind: "auto",
          base_url: `${baseUrl}/go`,
          api_key_env: "GO_KEY",
          headers: {
            "x-opencode-session": "ses_auto",
            "User-Agent": "modelmadoguchi-test",
          },
        },
      },
      models: { "alias-chat": { target: "go/chat-a" } },
    },
    { env: ENV },
  );
  return result.config;
}

function startAutoE2E(
  handlerFactory: (baseUrl: () => string) => MockHandler,
  options: { now?: () => number } = {},
): AutoE2E {
  let baseUrl = "";
  const server = startMockServer(handlerFactory(() => baseUrl));
  running.push(server);
  baseUrl = server.url;
  const config = buildConfig(baseUrl);
  const app = createApp({ config, env: ENV, now: options.now ?? (() => FIXED_NOW_MS) });
  return { server, app, config };
}

interface ModelSpec {
  id: string;
  type: string;
  recommended: string;
  protocols: Record<string, string>;
}

function catalogEntries(baseUrl: string): ModelSpec[] {
  return [
    {
      id: "chat-a",
      type: "chat",
      recommended: "chat-completions",
      protocols: { "chat-completions": `${baseUrl}/go/openai/v1` },
    },
    {
      id: "resp-a",
      type: "chat",
      recommended: "responses",
      protocols: { responses: `${baseUrl}/go/openai/v1` },
    },
    {
      id: "msg-a",
      type: "chat",
      recommended: "messages",
      protocols: { messages: `${baseUrl}/go/anthropic/v1` },
    },
    {
      id: "gem-a",
      type: "chat",
      recommended: "interactions",
      protocols: {
        interactions: `${baseUrl}/go/google/v1beta`,
        "generate-content": `${baseUrl}/go/google/v1beta`,
      },
    },
    {
      id: "embed-a",
      type: "embedding",
      recommended: "embeddings",
      protocols: { embeddings: `${baseUrl}/go/openai/v1` },
    },
    {
      id: "decision-a",
      type: "decision",
      recommended: "systemone",
      protocols: { systemone: `${baseUrl}/go/systemone/v1` },
    },
    {
      id: "unsupported-a",
      type: "chat",
      recommended: "interactions",
      protocols: { interactions: `${baseUrl}/go/google/v1beta` },
    },
  ];
}

function rawCatalog(models: readonly ModelSpec[]): unknown {
  return {
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      type: model.type,
      recommended_api: model.recommended,
      api: Object.fromEntries(
        Object.entries(model.protocols).map(([protocol, baseUrlValue]) => [
          protocol,
          { base_url: baseUrlValue },
        ]),
      ),
    })),
  };
}

function chatResponse(model: string, content: string): Response {
  return jsonResponse({
    id: "chatcmpl-up",
    object: "chat.completion",
    created: 1,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function responsesResponse(model: string, text: string): Response {
  return jsonResponse({
    id: "resp-up",
    object: "response",
    status: "completed",
    model,
    output: [
      {
        id: "msg-up",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
}

function messagesResponse(model: string, text: string): Response {
  return jsonResponse({
    id: "msg-up",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function googleResponse(text: string): Response {
  return jsonResponse({
    candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  });
}

function embeddingsResponse(model: string): Response {
  return jsonResponse({
    object: "list",
    data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
    model,
    usage: { prompt_tokens: 1, total_tokens: 1 },
  });
}

function bodyOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("expected request body to be an object");
  return value;
}

function chatContent(body: Record<string, unknown>): string {
  const choices = body.choices;
  if (!Array.isArray(choices)) throw new Error("missing choices");
  const first = choices[0];
  if (!isRecord(first)) throw new Error("missing first choice");
  const message = first.message;
  if (!isRecord(message)) throw new Error("missing message");
  return typeof message.content === "string" ? message.content : "";
}

function responsesText(body: Record<string, unknown>): string {
  const output = body.output;
  if (!Array.isArray(output)) throw new Error("missing output");
  for (const item of output) {
    if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && typeof part.text === "string") return part.text;
    }
  }
  return "";
}

function chatCompletionResponse(body: Record<string, unknown>): Response {
  if (body.stream !== true) return chatResponse("chat-a", "from chat");
  return sseResponse([
    sseFrame(
      JSON.stringify({
        id: "chatcmpl-up",
        object: "chat.completion.chunk",
        created: 1,
        model: "chat-a",
        choices: [
          { index: 0, delta: { role: "assistant", content: "streamed" }, finish_reason: null },
        ],
      }),
    ),
    sseFrame(
      JSON.stringify({
        id: "chatcmpl-up",
        object: "chat.completion.chunk",
        created: 1,
        model: "chat-a",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      }),
    ),
  ]);
}

function inferenceHandler(request: RecordedRequest): Response {
  if (request.path === "/go/openai/v1/chat/completions") {
    return chatCompletionResponse(bodyOf(request.body));
  }
  if (request.path === "/go/openai/v1/responses")
    return responsesResponse("resp-a", "from responses");
  if (request.path === "/go/anthropic/v1/messages")
    return messagesResponse("msg-a", "from messages");
  if (request.path === "/go/google/v1beta/models/gem-a:generateContent") {
    return googleResponse("from google");
  }
  if (request.path === "/go/openai/v1/embeddings") return embeddingsResponse("embed-a");
  return jsonResponse({ error: { message: `unexpected path ${request.path}` } }, 404);
}

interface HandlerOptions {
  models?: () => ModelSpec[];
  failCatalog?: () => boolean;
}

function baseHandler(baseUrl: () => string, options: HandlerOptions = {}): MockHandler {
  return (request) => {
    if (request.path !== "/go/v1/models") return inferenceHandler(request);
    if (options.failCatalog?.() === true) {
      return jsonResponse({ error: { message: "catalog down", type: "server_error" } }, 500);
    }
    const url = baseUrl();
    return jsonResponse(rawCatalog(options.models?.() ?? catalogEntries(url)));
  };
}

async function postChat(
  app: Hono,
  model: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await apiPost(app, "/v1/chat/completions", {
    model,
    messages: [{ role: "user", content: "hi" }],
  });
  return { status: response.status, body: await responseJson(response) };
}

function upstreamRequest(server: MockServer, path: string): RecordedRequest | undefined {
  return server.requests.find((request) => request.path === path);
}

describe("auto provider chat-completions routing", () => {
  test("routes a chat-completions model and an alias to the native base url", async () => {
    const { server, app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const direct = await postChat(app, "go/chat-a");
    expect(direct.status).toBe(200);
    expect(chatContent(direct.body)).toBe("from chat");
    const alias = await postChat(app, "alias-chat");
    expect(alias.status).toBe(200);
    const request = upstreamRequest(server, "/go/openai/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer go-secret");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_auto");
    expect(request?.headers.get("user-agent")).toBe("modelmadoguchi-test");
    expect(bodyOf(request?.body).model).toBe("chat-a");
    expect(server.requests.filter((entry) => entry.path === "/go/v1/models")).toHaveLength(1);
  });
});

describe("auto provider responses routing", () => {
  test("routes a responses-native model through the Responses adapter", async () => {
    const { server, app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const result = await postChat(app, "go/resp-a");
    expect(result.status).toBe(200);
    expect(chatContent(result.body)).toBe("from responses");
    const request = upstreamRequest(server, "/go/openai/v1/responses");
    expect(request?.headers.get("authorization")).toBe("Bearer go-secret");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_auto");
    expect(bodyOf(request?.body).model).toBe("resp-a");
  });
});

describe("auto provider anthropic routing", () => {
  test("routes a messages-native model through the Anthropic adapter with both auth headers", async () => {
    const { server, app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const result = await postChat(app, "go/msg-a");
    expect(result.status).toBe(200);
    expect(chatContent(result.body)).toBe("from messages");
    const request = upstreamRequest(server, "/go/anthropic/v1/messages");
    expect(request?.headers.get("x-api-key")).toBe("go-secret");
    expect(request?.headers.get("authorization")).toBe("Bearer go-secret");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_auto");
    expect(request?.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(bodyOf(request?.body).model).toBe("msg-a");
  });
});

describe("auto provider google routing", () => {
  test("falls back from interactions to generate-content and sends Google auth", async () => {
    const { server, app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const result = await postChat(app, "go/gem-a");
    expect(result.status).toBe(200);
    expect(chatContent(result.body)).toBe("from google");
    const request = upstreamRequest(server, "/go/google/v1beta/models/gem-a:generateContent");
    expect(request?.headers.get("x-goog-api-key")).toBe("go-secret");
    expect(request?.headers.get("authorization")).toBe("Bearer go-secret");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_auto");
  });
});

describe("auto provider Responses endpoint", () => {
  test("serves downstream Responses requests through the native Responses adapter", async () => {
    const { server, app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const response = await apiPost(app, "/v1/responses", { model: "go/resp-a", input: "hi" });
    expect(response.status).toBe(200);
    expect(responsesText(await responseJson(response))).toBe("from responses");
    expect(server.requests.some((request) => request.path === "/go/openai/v1/responses")).toBe(
      true,
    );
  });
});

describe("auto provider model listing and embeddings", () => {
  test("lists routable models and routes embeddings to the native embeddings endpoint", async () => {
    const { server, app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const models = await apiGet(app, "/v1/models");
    expect(models.status).toBe(200);
    const data = (await responseJson(models)).data;
    if (!Array.isArray(data)) throw new Error("missing model list");
    expect(data.map((entry) => recordOf(entry).id)).toEqual([
      "alias-chat",
      "go/chat-a",
      "go/resp-a",
      "go/msg-a",
      "go/gem-a",
      "go/embed-a",
    ]);
    const embeddings = await apiPost(app, "/v1/embeddings", {
      model: "go/embed-a",
      input: "hello",
    });
    expect(embeddings.status).toBe(200);
    const request = upstreamRequest(server, "/go/openai/v1/embeddings");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_auto");
    expect(bodyOf(request?.body).model).toBe("embed-a");
  });
});

describe("auto provider unsupported operations", () => {
  test("rejects operations that the selected model type does not support", async () => {
    const { app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const cases = [
      { path: "/v1/chat/completions", model: "go/embed-a", body: { messages: [] } },
      { path: "/v1/embeddings", model: "go/chat-a", body: { input: "hello" } },
      { path: "/v1/chat/completions", model: "go/decision-a", body: { messages: [] } },
      { path: "/v1/chat/completions", model: "go/unsupported-a", body: { messages: [] } },
    ];
    for (const item of cases) {
      const response = await apiPost(app, item.path, {
        model: item.model,
        ...item.body,
        ...(item.path === "/v1/chat/completions"
          ? { messages: [{ role: "user", content: "hi" }] }
          : {}),
      });
      expect(response.status).toBe(400);
      expect(recordOf((await responseJson(response)).error).code).toBe(
        "unsupported_model_operation",
      );
    }
  });
});

describe("auto provider catalog updates", () => {
  test("follows catalog additions without config changes and reports missing models", async () => {
    let models: ModelSpec[] = [];
    const { server, app } = startAutoE2E((baseUrl) =>
      baseHandler(baseUrl, { models: () => models }),
    );
    const real = catalogEntries(server.url);
    models = real.filter((model) => model.id === "chat-a");
    const first = await postChat(app, "go/chat-a");
    expect(first.status).toBe(200);
    const catalogRequests = () =>
      server.requests.filter((request) => request.path === "/go/v1/models").length;
    expect(catalogRequests()).toBe(1);

    const chatModel = real.find((model) => model.id === "chat-a");
    if (chatModel === undefined) throw new Error("test setup: chat-a missing");
    models = [...models, { ...chatModel, id: "chat-b" }];
    const added = await postChat(app, "go/chat-b");
    expect(added.status).toBe(200);
    expect(catalogRequests()).toBe(2);

    const missing = await postChat(app, "go/missing");
    expect(missing.status).toBe(404);
    expect(recordOf(missing.body.error).code).toBe("model_not_found");
  });

  test("removes a model after the routing cache TTL", async () => {
    let now = FIXED_NOW_MS;
    let models: ModelSpec[] = [];
    const { server, app } = startAutoE2E(
      (baseUrl) => baseHandler(baseUrl, { models: () => models }),
      { now: () => now },
    );
    models = catalogEntries(server.url).filter((model) => model.id === "chat-a");
    expect((await postChat(app, "go/chat-a")).status).toBe(200);
    models = [];
    now += ROUTING_CATALOG_TTL_MS + 1;
    const removed = await postChat(app, "go/chat-a");
    expect(removed.status).toBe(404);
    expect(recordOf(removed.body.error).code).toBe("model_not_found");
    expect(server.requests.filter((request) => request.path === "/go/v1/models")).toHaveLength(2);
  });
});

describe("auto provider streaming", () => {
  test("streams through the selected native adapter", async () => {
    const { app } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const response = await apiPost(app, "/v1/chat/completions", {
      model: "go/chat-a",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("streamed");
  });
});

describe("auto provider catalog failures", () => {
  test("returns catalog_unavailable when the catalog cannot be fetched", async () => {
    const { app } = startAutoE2E((baseUrl) => baseHandler(baseUrl, { failCatalog: () => true }));
    const result = await postChat(app, "go/chat-a");
    expect(result.status).toBe(503);
    expect(recordOf(result.body.error).code).toBe("catalog_unavailable");
  });

  test("reports catalog_metadata_unavailable for an entry without native api data", async () => {
    const { app } = startAutoE2E((baseUrl) => (request) => {
      if (request.path !== "/go/v1/models") return baseHandler(baseUrl)(request);
      const url = baseUrl();
      return jsonResponse({
        object: "list",
        data: [
          { id: "chat-a", name: "chat-a" },
          {
            id: "resp-a",
            type: "chat",
            recommended_api: "responses",
            api: { responses: { base_url: `${url}/go/openai/v1` } },
          },
        ],
      });
    });
    const result = await postChat(app, "go/chat-a");
    expect(result.status).toBe(503);
    expect(recordOf(result.body.error).code).toBe("catalog_metadata_unavailable");
  });
});

describe("auto provider missing API key", () => {
  test("reports upstream_api_key_missing without fetching the catalog", async () => {
    const { server, config } = startAutoE2E((baseUrl) => baseHandler(baseUrl));
    const app = createApp({ config, env: {}, now: () => FIXED_NOW_MS });
    const result = await postChat(app, "go/chat-a");
    expect(result.status).toBe(500);
    expect(recordOf(result.body.error).code).toBe("upstream_api_key_missing");
    expect(server.requests).toHaveLength(0);
  });
});

describe("auto provider with discovery disabled", () => {
  test("still routes catalog models while GET /v1/models omits them", async () => {
    let baseUrl = "";
    const server = startMockServer((request) => baseHandler(() => baseUrl)(request));
    running.push(server);
    baseUrl = server.url;
    const config = parseConfig(
      {
        auth: { api_keys: [DOWNSTREAM_KEY] },
        providers: {
          go: {
            kind: "auto",
            base_url: `${baseUrl}/go`,
            api_key_env: "GO_KEY",
            discover_models: false,
          },
        },
        discovery: { enabled: false },
      },
      { env: ENV },
    ).config;
    const app = createApp({ config, env: ENV, now: () => FIXED_NOW_MS });
    const models = await apiGet(app, "/v1/models");
    expect(models.status).toBe(200);
    expect((await responseJson(models)).data).toEqual([]);
    const result = await postChat(app, "go/chat-a");
    expect(result.status).toBe(200);
    expect(server.requests.filter((request) => request.path === "/go/v1/models")).toHaveLength(1);
  });
});
