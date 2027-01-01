import { afterEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { createApp } from "../src/app";
import { type Config, parseConfig } from "../src/config/schema";
import { apiPost, DOWNSTREAM_KEY, FIXED_NOW_MS } from "./helpers/e2e";
import { jsonResponse, type MockServer, startMockServer } from "./helpers/mock-upstream";

const ENV: Readonly<Record<string, string>> = { UP_KEY: "sk-upstream" };
const running: MockServer[] = [];

afterEach(() => {
  for (const server of running.splice(0)) server.stop();
});

function chatResponse(): Response {
  return jsonResponse({
    id: "chatcmpl-up",
    object: "chat.completion",
    created: 1,
    model: "up-model",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function messagesResponse(): Response {
  return jsonResponse({
    id: "msg-up",
    type: "message",
    role: "assistant",
    model: "msg-model",
    content: [{ type: "text", text: "from messages" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function embeddingsResponse(): Response {
  return jsonResponse({
    object: "list",
    data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
    model: "embed",
    usage: { prompt_tokens: 1, total_tokens: 1 },
  });
}

function handler(request: { path: string }): Response {
  if (request.path === "/openai/v1/chat/completions") return chatResponse();
  if (request.path === "/openai/v1/embeddings") return embeddingsResponse();
  if (request.path === "/go/anthropic/v1/messages") return messagesResponse();
  return jsonResponse({ error: { message: `unexpected ${request.path}` } }, 404);
}

interface E2E {
  server: MockServer;
  app: Hono;
}

function start(
  configFor: (baseUrl: string) => Config,
  extraHandler?: (request: { path: string }) => Response | undefined,
): E2E {
  const server = startMockServer((request) => extraHandler?.(request) ?? handler(request));
  running.push(server);
  const config = configFor(server.url);
  const app = createApp({ config, env: ENV, now: () => FIXED_NOW_MS });
  return { server, app };
}

function baseConfig(baseUrl: string, overrides: Record<string, unknown> = {}): Config {
  return parseConfig(
    {
      auth: { api_keys: [DOWNSTREAM_KEY] },
      providers: {
        p: {
          kind: "openai-chat",
          base_url: `${baseUrl}/openai/v1`,
          api_key_env: "UP_KEY",
          headers: { "x-static": "static" },
        },
      },
      models: { "chat-alias": { target: "p/up-model" } },
      ...overrides,
    },
    { env: ENV },
  ).config;
}

function chatHeaders(): Record<string, string> {
  return {
    "x-opencode-session": "ses_direct",
    "x-client-session": "ses_abc",
    "x-debug": "1",
    "x-internal": "secret",
    "x-static": "client-static",
    "x-forwarded-for": "203.0.113.1",
    "user-agent": "client-ua",
    cookie: "a=b",
    "x-api-key": "downstream-key",
  };
}

describe("request header forwarding", () => {
  test("forwards safe downstream headers and applies conditional rules", async () => {
    const { server, app } = start((baseUrl) =>
      baseConfig(baseUrl, {
        request_headers: { forward: true, exclude: ["x-internal"] },
        header_rules: [
          {
            providers: ["p"],
            request_headers: { "x-client-session": "ses_*" },
            set: { "x-mapped": "{header:x-client-session}", "x-rule": "matched" },
            remove: ["x-debug"],
          },
          { models: ["chat-alias"], set: { "x-model-rule": "alias" } },
          { models: ["other-alias"], set: { "x-other": "no" } },
        ],
      }),
    );
    const response = await apiPost(
      app,
      "/v1/chat/completions",
      { model: "chat-alias", messages: [{ role: "user", content: "hi" }] },
      { headers: chatHeaders() },
    );
    expect(response.status).toBe(200);
    const request = server.requests[0];
    expect(request?.path).toBe("/openai/v1/chat/completions");
    expect(request?.headers.get("authorization")).toBe("Bearer sk-upstream");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_direct");
    expect(request?.headers.get("x-client-session")).toBe("ses_abc");
    expect(request?.headers.get("x-forwarded-for")).toBe("203.0.113.1");
    expect(request?.headers.get("user-agent")).toBe("client-ua");
    expect(request?.headers.get("x-static")).toBe("static");
    expect(request?.headers.get("x-mapped")).toBe("ses_abc");
    expect(request?.headers.get("x-rule")).toBe("matched");
    expect(request?.headers.get("x-model-rule")).toBe("alias");
    expect(request?.headers.get("x-other")).toBeNull();
    expect(request?.headers.get("x-debug")).toBeNull();
    expect(request?.headers.get("x-internal")).toBeNull();
    expect(request?.headers.get("cookie")).toBeNull();
    expect(request?.headers.get("x-api-key")).toBeNull();
  });
});

describe("request header forwarding controls", () => {
  test("forward=false stops automatic forwarding while rules can still copy headers", async () => {
    const { server, app } = start((baseUrl) =>
      baseConfig(baseUrl, {
        request_headers: { forward: false },
        header_rules: [
          {
            providers: ["p"],
            request_headers: { "x-client-session": "ses_*" },
            set: { "x-mapped": "{header:x-client-session}" },
          },
        ],
      }),
    );
    const response = await apiPost(
      app,
      "/v1/chat/completions",
      { model: "chat-alias", messages: [{ role: "user", content: "hi" }] },
      { headers: chatHeaders() },
    );
    expect(response.status).toBe(200);
    const request = server.requests[0];
    expect(request?.headers.get("x-client-session")).toBeNull();
    expect(request?.headers.get("x-opencode-session")).toBeNull();
    expect(request?.headers.get("x-mapped")).toBe("ses_abc");
    expect(request?.headers.get("x-static")).toBe("static");
  });

  test("applies forwarded headers and rules to embedding requests", async () => {
    const { server, app } = start((baseUrl) =>
      baseConfig(baseUrl, {
        request_headers: { forward: true },
        header_rules: [{ providers: ["p"], set: { "x-embed": "yes" } }],
      }),
    );
    const response = await apiPost(
      app,
      "/v1/embeddings",
      { model: "p/embed", input: "hello" },
      { headers: { "x-client-session": "ses_embed" } },
    );
    expect(response.status).toBe(200);
    const request = server.requests[0];
    expect(request?.path).toBe("/openai/v1/embeddings");
    expect(request?.headers.get("x-client-session")).toBe("ses_embed");
    expect(request?.headers.get("x-embed")).toBe("yes");
  });
});

describe("request header rules and adapter-managed headers", () => {
  test("adapter headers override rule values case-insensitively", async () => {
    const { server, app } = start((baseUrl) =>
      baseConfig(baseUrl, {
        header_rules: [
          {
            set: {
              "Content-Type": "text/plain",
              Accept: "text/plain",
              Authorization: "Bearer rule-key",
              "X-API-Key": "rule-key",
            },
          },
        ],
      }),
    );
    const response = await apiPost(
      app,
      "/v1/chat/completions",
      { model: "p/up-model", messages: [{ role: "user", content: "hi" }] },
      { headers: { "x-opencode-session": "ses_rule" } },
    );
    expect(response.status).toBe(200);
    const request = server.requests[0];
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(request?.headers.get("accept")).toBe("application/json");
    expect(request?.headers.get("authorization")).toBe("Bearer sk-upstream");
    expect(request?.headers.get("x-api-key")).toBe("rule-key");
  });
});

describe("request header forwarding for Responses", () => {
  test("forwards headers and applies rules to Responses requests", async () => {
    const { server, app } = start((baseUrl) =>
      baseConfig(baseUrl, {
        header_rules: [{ providers: ["p"], set: { "x-resp-rule": "yes" } }],
      }),
    );
    const response = await apiPost(
      app,
      "/v1/responses",
      { model: "p/up-model", input: "hi" },
      { headers: { "x-client-session": "ses_resp" } },
    );
    expect(response.status).toBe(200);
    const request = server.requests[0];
    expect(request?.path).toBe("/openai/v1/chat/completions");
    expect(request?.headers.get("x-client-session")).toBe("ses_resp");
    expect(request?.headers.get("x-resp-rule")).toBe("yes");
  });
});

const AUTO_HEADER_RULES = [
  {
    provider_kinds: ["auto"],
    upstream_kinds: ["anthropic"],
    set: { "x-native": "anthropic", Authorization: "Bearer rule-key" },
  },
  {
    provider_kinds: ["auto"],
    upstream_kinds: ["openai-chat"],
    set: { "x-native": "chat" },
  },
];

describe("request header rules with auto providers", () => {
  test("matches configured kind and effective upstream kind", async () => {
    let baseUrl = "";
    const server = startMockServer((request) => {
      if (request.path === "/go/v1/models") {
        return jsonResponse({
          object: "list",
          data: [
            {
              id: "msg-model",
              type: "chat",
              recommended_api: "messages",
              api: { messages: { base_url: `${baseUrl}/go/anthropic/v1` } },
            },
          ],
        });
      }
      return handler(request);
    });
    running.push(server);
    baseUrl = server.url;
    const config = parseConfig(
      {
        auth: { api_keys: [DOWNSTREAM_KEY] },
        providers: {
          go: {
            kind: "auto",
            base_url: `${baseUrl}/go`,
            api_key_env: "UP_KEY",
          },
        },
        header_rules: AUTO_HEADER_RULES,
      },
      { env: ENV },
    ).config;
    const app = createApp({ config, env: ENV, now: () => FIXED_NOW_MS });
    const response = await apiPost(
      app,
      "/v1/chat/completions",
      { model: "go/msg-model", messages: [{ role: "user", content: "hi" }] },
      { headers: { "x-opencode-session": "ses_down", "x-client-session": "ses_client" } },
    );
    expect(response.status).toBe(200);
    const request = server.requests.find((entry) => entry.path === "/go/anthropic/v1/messages");
    expect(request?.headers.get("authorization")).toBe("Bearer sk-upstream");
    expect(request?.headers.get("x-api-key")).toBe("sk-upstream");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_down");
    expect(request?.headers.get("x-client-session")).toBe("ses_client");
    expect(request?.headers.get("x-native")).toBe("anthropic");
  });
});
