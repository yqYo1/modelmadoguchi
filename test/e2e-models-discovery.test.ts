import { afterEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { createApp } from "../src/app";
import { type Config, parseConfig } from "../src/config/schema";
import type { Logger } from "../src/server/log";
import { isRecord } from "../src/util/json";
import {
  apiGet,
  apiPost,
  DOWNSTREAM_KEY,
  FIXED_CREATED,
  FIXED_NOW_MS,
  PROVIDER_ENV,
  recordOf,
  responseJson,
} from "./helpers/e2e";
import {
  jsonResponse,
  type MockHandler,
  type MockServer,
  startMockServer,
} from "./helpers/mock-upstream";

interface RawConfig {
  providers: Record<string, unknown>;
  models?: Record<string, unknown>;
  discovery?: Record<string, unknown>;
}

interface CustomE2E {
  app: Hono;
  mock: MockServer;
  config: Config;
  warnings: string[];
}

const servers: MockServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function startCustomE2E(handler: MockHandler, rawFor: (baseUrl: string) => RawConfig): CustomE2E {
  const mock = startMockServer(handler);
  servers.push(mock);
  const raw = rawFor(mock.url);
  const warnings: string[] = [];
  const logger: Logger = {
    info: () => undefined,
    warn: (message) => warnings.push(message),
    error: () => undefined,
  };
  const config = parseConfig(
    {
      auth: { api_keys: [DOWNSTREAM_KEY] },
      providers: raw.providers,
      ...(raw.models === undefined ? {} : { models: raw.models }),
      ...(raw.discovery === undefined ? {} : { discovery: raw.discovery }),
    },
    { env: PROVIDER_ENV },
  ).config;
  const app = createApp({ config, env: PROVIDER_ENV, now: () => FIXED_NOW_MS, logger });
  return { app, mock, config, warnings };
}

function openAIProvider(
  baseUrl: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "openai-chat",
    base_url: `${baseUrl}/openai/v1`,
    api_key_env: "OA_KEY",
    ...extra,
  };
}

function googleProvider(baseUrl: string): Record<string, unknown> {
  return {
    kind: "google",
    base_url: `${baseUrl}/google/v1beta`,
    api_key_env: "GOOGLE_KEY",
  };
}

function anthropicProvider(baseUrl: string): Record<string, unknown> {
  return {
    kind: "anthropic",
    base_url: `${baseUrl}/anthropic`,
    api_key_env: "ANTHROPIC_KEY",
  };
}

async function modelIds(response: Response): Promise<string[]> {
  const body = await responseJson(response);
  if (!Array.isArray(body.data)) return [];
  const ids: string[] = [];
  for (const entry of body.data) {
    if (isRecord(entry) && typeof entry.id === "string") ids.push(entry.id);
  }
  return ids;
}

function chatFixture(text: string): Response {
  return jsonResponse({
    id: "chatcmpl-up",
    object: "chat.completion",
    created: 1,
    model: "gpt-new",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function embeddingFixture(): Response {
  return jsonResponse({
    object: "list",
    data: [{ index: 0, embedding: [0.1, 0.2] }],
    model: "embed-new",
    usage: { prompt_tokens: 1, total_tokens: 1 },
  });
}

describe("GET /v1/models with upstream discovery", () => {
  test("merges aliases, configured targets and discovered models in order", async () => {
    const { app } = startCustomE2E(
      (request) => {
        if (request.path === "/openai/v1/models") {
          return jsonResponse({ data: [{ id: "gpt-a" }, { id: "gpt-b" }] });
        }
        if (request.path === "/google/v1beta/models") {
          return jsonResponse({ models: [{ name: "models/gemini-x" }] });
        }
        return jsonResponse({}, 404);
      },
      (baseUrl) => ({
        providers: { oa: openAIProvider(baseUrl), gemini: googleProvider(baseUrl) },
        models: { fast: { target: "oa/gpt-a" } },
      }),
    );
    const response = await apiGet(app, "/v1/models");
    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      object: "list",
      data: ["fast", "oa/gpt-a", "oa/gpt-b", "gemini/gemini-x"].map((id) => ({
        id,
        object: "model",
        created: FIXED_CREATED,
        owned_by: "modelmadoguchi",
      })),
    });
  });

  test("discovers new upstream models on the next request without config changes", async () => {
    const upstream = ["gpt-a"];
    const { app, mock } = startCustomE2E(
      (request) =>
        request.path === "/openai/v1/models"
          ? jsonResponse({ data: upstream.map((id) => ({ id })) })
          : jsonResponse({}, 404),
      (baseUrl) => ({ providers: { oa: openAIProvider(baseUrl) } }),
    );
    expect(await modelIds(await apiGet(app, "/v1/models"))).toEqual(["oa/gpt-a"]);
    upstream.push("gpt-b");
    expect(await modelIds(await apiGet(app, "/v1/models"))).toEqual(["oa/gpt-a", "oa/gpt-b"]);
    expect(mock.requests.filter((request) => request.path === "/openai/v1/models")).toHaveLength(2);
  });

  test("still returns configured models when one upstream model list fails", async () => {
    const { app, warnings } = startCustomE2E(
      (request) => {
        if (request.path === "/openai/v1/models") {
          return jsonResponse({ data: [{ id: "gpt-a" }] });
        }
        if (request.path === "/anthropic/models") {
          return jsonResponse(
            { type: "error", error: { type: "not_found_error", message: "no models" } },
            404,
          );
        }
        return jsonResponse({}, 404);
      },
      (baseUrl) => ({
        providers: { oa: openAIProvider(baseUrl), claude: anthropicProvider(baseUrl) },
        models: { fast: { target: "oa/gpt-a" } },
      }),
    );
    const response = await apiGet(app, "/v1/models");
    expect(response.status).toBe(200);
    expect(await modelIds(response)).toEqual(["fast", "oa/gpt-a"]);
    expect(warnings.some((warning) => warning.includes('provider "claude"'))).toBe(true);
  });
});

describe("discovered models are directly usable", () => {
  test("chat and embeddings route provider/model without [models] entries", async () => {
    const { app, mock } = startCustomE2E(
      (request) => {
        if (request.path === "/openai/v1/models") {
          return jsonResponse({ data: [{ id: "gpt-new" }, { id: "embed-new" }] });
        }
        if (request.path === "/openai/v1/chat/completions") return chatFixture("hello");
        if (request.path === "/openai/v1/embeddings") return embeddingFixture();
        return jsonResponse({}, 404);
      },
      (baseUrl) => ({ providers: { oa: openAIProvider(baseUrl) } }),
    );
    expect(await modelIds(await apiGet(app, "/v1/models"))).toEqual(["oa/gpt-new", "oa/embed-new"]);
    const chat = await apiPost(app, "/v1/chat/completions", {
      model: "oa/gpt-new",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(chat.status).toBe(200);
    expect((await responseJson(chat)).model).toBe("oa/gpt-new");
    const chatRequest = mock.requests.find(
      (request) => request.path === "/openai/v1/chat/completions",
    );
    expect(recordOf(chatRequest?.body).model).toBe("gpt-new");
    const embeddings = await apiPost(app, "/v1/embeddings", {
      model: "oa/embed-new",
      input: "hello",
    });
    expect(embeddings.status).toBe(200);
    const embedRequest = mock.requests.find((request) => request.path === "/openai/v1/embeddings");
    expect(recordOf(embedRequest?.body).model).toBe("embed-new");
  });
});

describe("discovery opt-out and missing keys", () => {
  test("makes no upstream requests when discovery.enabled is false", async () => {
    const { app, mock } = startCustomE2E(
      () => jsonResponse({ data: [{ id: "gpt-a" }] }),
      (baseUrl) => ({
        providers: { oa: openAIProvider(baseUrl) },
        models: { fast: { target: "oa/gpt-a" } },
        discovery: { enabled: false },
      }),
    );
    expect(await modelIds(await apiGet(app, "/v1/models"))).toEqual(["fast", "oa/gpt-a"]);
    expect(mock.requests).toHaveLength(0);
  });

  test("skips a provider with discover_models = false and lists the rest", async () => {
    const { app, mock } = startCustomE2E(
      (request) => {
        if (request.path === "/openai/v1/models") {
          return jsonResponse({ data: [{ id: "gpt-a" }] });
        }
        if (request.path === "/google/v1beta/models") {
          return jsonResponse({ models: [{ name: "models/gemini-x" }] });
        }
        return jsonResponse({}, 404);
      },
      (baseUrl) => ({
        providers: {
          oa: openAIProvider(baseUrl, { discover_models: false }),
          gemini: googleProvider(baseUrl),
        },
        models: { fast: { target: "oa/gpt-a" } },
      }),
    );
    expect(await modelIds(await apiGet(app, "/v1/models"))).toEqual([
      "fast",
      "oa/gpt-a",
      "gemini/gemini-x",
    ]);
    expect(mock.requests.map((request) => request.path)).toEqual(["/google/v1beta/models"]);
  });

  test("skips providers whose API key environment variable is missing", async () => {
    const { app, mock } = startCustomE2E(
      (request) => {
        if (request.path === "/openai/v1/models") {
          return jsonResponse({ data: [{ id: "gpt-a" }] });
        }
        return jsonResponse({ data: [{ id: "should-not-fetch" }] });
      },
      (baseUrl) => ({
        providers: {
          oa: openAIProvider(baseUrl),
          missing: {
            kind: "openai-chat",
            base_url: `${baseUrl}/missing/v1`,
            api_key_env: "NOT_SET_KEY",
          },
        },
      }),
    );
    expect(await modelIds(await apiGet(app, "/v1/models"))).toEqual(["oa/gpt-a"]);
    expect(mock.requests.map((request) => request.path)).toEqual(["/openai/v1/models"]);
  });
});
