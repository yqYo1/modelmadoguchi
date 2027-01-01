import { afterEach, describe, expect, test } from "bun:test";
import { type Config, parseConfig, type ProviderConfig } from "../src/config/schema";
import { GatewayError } from "../src/errors";
import {
  type CatalogModel,
  isListableCatalogModel,
  ModelCatalog,
  parseCatalogModel,
  parseCatalogPage,
  ROUTING_CATALOG_TTL_MS,
  selectNativeRoute,
} from "../src/routing/catalog";
import type { Logger } from "../src/server/log";
import {
  jsonResponse,
  type MockHandler,
  type MockServer,
  sleep,
  startMockServer,
} from "./helpers/mock-upstream";

const ENV: Readonly<Record<string, string>> = { GO_KEY: "go-secret" };
const servers: MockServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function mock(handler: MockHandler): MockServer {
  const server = startMockServer(handler);
  servers.push(server);
  return server;
}

function captureLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      info: () => undefined,
      warn: (message) => warnings.push(message),
      error: () => undefined,
    },
  };
}

function buildConfig(
  baseUrl: string,
  options: { discovery?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Config {
  const result = parseConfig(
    {
      auth: { api_keys: ["downstream-key"] },
      providers: {
        go: {
          kind: "auto",
          base_url: `${baseUrl}/go`,
          api_key_env: "GO_KEY",
          ...(options.headers === undefined ? {} : { headers: options.headers }),
        },
      },
      ...(options.discovery === undefined ? {} : { discovery: options.discovery }),
    },
    { env: ENV },
  );
  return result.config;
}

function providerOf(config: Config, name = "go"): ProviderConfig {
  const provider = config.providers[name];
  if (provider === undefined) throw new Error(`test setup: provider ${name} missing`);
  return provider;
}

function catalogFor(
  config: Config,
  options: { env?: Readonly<Record<string, string | undefined>>; now?: () => number } = {},
): { catalog: ModelCatalog; warnings: string[] } {
  const { logger, warnings } = captureLogger();
  const catalog = new ModelCatalog({
    config,
    env: options.env ?? ENV,
    now: options.now ?? (() => 0),
    logger,
  });
  return { catalog, warnings };
}

interface ModelSpec {
  id: string;
  type?: string;
  recommended?: string;
  protocols: Record<string, string>;
}

function rawModel(spec: ModelSpec): Record<string, unknown> {
  const api: Record<string, unknown> = {};
  for (const [protocol, baseUrl] of Object.entries(spec.protocols)) {
    api[protocol] = { base_url: baseUrl };
  }
  return {
    id: spec.id,
    ...(spec.type === undefined ? {} : { type: spec.type }),
    ...(spec.recommended === undefined ? {} : { recommended_api: spec.recommended }),
    api,
  };
}

function catalogResponse(models: readonly ModelSpec[]): Response {
  return jsonResponse({ object: "list", data: models.map(rawModel) });
}

const SAMPLE_MODELS: readonly ModelSpec[] = [
  {
    id: "chat-a",
    type: "chat",
    recommended: "chat-completions",
    protocols: { "chat-completions": "https://example.test/go/openai/v1" },
  },
  {
    id: "resp-a",
    type: "chat",
    recommended: "responses",
    protocols: { responses: "https://example.test/go/openai/v1" },
  },
  {
    id: "msg-a",
    type: "chat",
    recommended: "messages",
    protocols: { messages: "https://example.test/go/anthropic/v1" },
  },
  {
    id: "gem-a",
    type: "chat",
    recommended: "interactions",
    protocols: {
      interactions: "https://example.test/go/google/v1beta",
      "generate-content": "https://example.test/go/google/v1beta",
    },
  },
  {
    id: "embed-a",
    type: "embedding",
    recommended: "embeddings",
    protocols: { embeddings: "https://example.test/go/openai/v1" },
  },
  {
    id: "decision-a",
    type: "decision",
    recommended: "systemone",
    protocols: { systemone: "https://example.test/go/systemone/v1" },
  },
  {
    id: "interactions-only",
    type: "chat",
    recommended: "interactions",
    protocols: { interactions: "https://example.test/go/google/v1beta" },
  },
];

function sample(id: string): ModelSpec {
  const found = SAMPLE_MODELS.find((model) => model.id === id);
  if (found === undefined) throw new Error(`test setup: model ${id} missing`);
  return found;
}

function mustModel(raw: unknown): CatalogModel {
  const model = parseCatalogModel(raw);
  if (model === undefined) throw new Error("test setup: expected a catalog model");
  return model;
}

function parsedModels(): Map<string, CatalogModel> {
  const models = new Map<string, CatalogModel>();
  for (const spec of SAMPLE_MODELS) {
    const model = mustModel(rawModel(spec));
    models.set(model.id, model);
  }
  return models;
}

function modelOf(models: ReadonlyMap<string, CatalogModel>, id: string): CatalogModel {
  const model = models.get(id);
  if (model === undefined) throw new Error(`test setup: model ${id} missing`);
  return model;
}

describe("catalog parsing", () => {
  test("parses native protocols, base urls, type and recommended_api", () => {
    const model = parseCatalogModel(
      rawModel({
        id: " gemini-4-argon ",
        type: "chat",
        recommended: "interactions",
        protocols: {
          "generate-content": "https://opencode.ai/inference/go/google/v1beta/",
          interactions: "https://opencode.ai/inference/go/google/v1beta",
        },
      }),
    );
    expect(model).toEqual({
      id: "gemini-4-argon",
      type: "chat",
      recommendedApi: "interactions",
      protocols: {
        "generate-content": { baseUrl: "https://opencode.ai/inference/go/google/v1beta" },
        interactions: { baseUrl: "https://opencode.ai/inference/go/google/v1beta" },
      },
    });
  });

  test("skips malformed entries and malformed protocol base urls", () => {
    expect(parseCatalogModel(null)).toBeUndefined();
    expect(parseCatalogModel({})).toBeUndefined();
    expect(parseCatalogModel({ id: "   " })).toBeUndefined();
    expect(parseCatalogModel({ id: "a", api: "nope" })).toEqual({ id: "a", protocols: {} });
    expect(
      parseCatalogModel({
        id: "a",
        api: {
          messages: { base_url: "https://example.test/anthropic" },
          responses: { base_url: 1 },
          broken: "nope",
        },
      }),
    ).toEqual({
      id: "a",
      protocols: { messages: { baseUrl: "https://example.test/anthropic" } },
    });
  });

  test("parses OpenAI-style pages and pagination cursors", () => {
    expect(parseCatalogPage(null)).toBeUndefined();
    expect(parseCatalogPage({ data: "nope" })).toBeUndefined();
    expect(parseCatalogPage({ object: "list" })).toBeUndefined();
    expect(
      parseCatalogPage({
        data: [rawModel(sample("chat-a")), { id: "bad", api: {} }],
        has_more: true,
        last_id: "chat-a",
      }),
    ).toEqual({
      models: [
        {
          id: "chat-a",
          type: "chat",
          recommendedApi: "chat-completions",
          protocols: { "chat-completions": { baseUrl: "https://example.test/go/openai/v1" } },
        },
        { id: "bad", protocols: {} },
      ],
      nextPageToken: "chat-a",
    });
    expect(parseCatalogPage({ data: [], has_more: true, last_id: "   " })).toEqual({ models: [] });
  });
});

describe("native route selection", () => {
  const models = parsedModels();

  test("uses recommended_api when supported", () => {
    expect(selectNativeRoute(modelOf(models, "chat-a"), "chat")).toEqual({
      protocol: "chat-completions",
      kind: "openai-chat",
      baseUrl: "https://example.test/go/openai/v1",
    });
    expect(selectNativeRoute(modelOf(models, "resp-a"), "chat")).toEqual({
      protocol: "responses",
      kind: "openai-responses",
      baseUrl: "https://example.test/go/openai/v1",
    });
    expect(selectNativeRoute(modelOf(models, "msg-a"), "chat")).toEqual({
      protocol: "messages",
      kind: "anthropic",
      baseUrl: "https://example.test/go/anthropic/v1",
    });
  });

  test("falls back to another supported native protocol when recommended_api is unsupported", () => {
    expect(selectNativeRoute(modelOf(models, "gem-a"), "chat")).toEqual({
      protocol: "generate-content",
      kind: "google",
      baseUrl: "https://example.test/go/google/v1beta",
    });
    expect(selectNativeRoute(modelOf(models, "interactions-only"), "chat")).toBeUndefined();
  });

  test("routes embedding models to openai-chat and rejects mismatched operations", () => {
    expect(selectNativeRoute(modelOf(models, "embed-a"), "embeddings")).toEqual({
      protocol: "embeddings",
      kind: "openai-chat",
      baseUrl: "https://example.test/go/openai/v1",
    });
    expect(selectNativeRoute(modelOf(models, "chat-a"), "embeddings")).toBeUndefined();
    expect(selectNativeRoute(modelOf(models, "embed-a"), "chat")).toBeUndefined();
    expect(selectNativeRoute(modelOf(models, "decision-a"), "chat")).toBeUndefined();
    expect(selectNativeRoute(modelOf(models, "decision-a"), "embeddings")).toBeUndefined();
  });

  test("lists chat and embedding models but not decision or unsupported models", () => {
    expect(isListableCatalogModel(modelOf(models, "chat-a"))).toBe(true);
    expect(isListableCatalogModel(modelOf(models, "embed-a"))).toBe(true);
    expect(isListableCatalogModel(modelOf(models, "decision-a"))).toBe(false);
    expect(isListableCatalogModel(modelOf(models, "interactions-only"))).toBe(false);
  });

  test("uses a stable priority when recommended_api is missing or has no base url", () => {
    const model = mustModel({
      id: "multi",
      type: "chat",
      api: {
        messages: { base_url: "https://example.test/anthropic" },
        responses: { base_url: "https://example.test/openai" },
        "chat-completions": { base_url: "https://example.test/openai" },
      },
    });
    expect(selectNativeRoute(model, "chat")?.protocol).toBe("chat-completions");
    const missingRecommended = mustModel({
      id: "multi",
      type: "chat",
      recommended_api: "chat-completions",
      api: {
        "chat-completions": { base_url: "" },
        messages: { base_url: "https://example.test/anthropic" },
      },
    });
    expect(selectNativeRoute(missingRecommended, "chat")).toEqual({
      protocol: "messages",
      kind: "anthropic",
      baseUrl: "https://example.test/anthropic",
    });
  });
});

describe("ModelCatalog fetching", () => {
  test("fetches the catalog from {base_url}/v1/models with auth and provider headers", async () => {
    const server = mock(() => catalogResponse(SAMPLE_MODELS));
    const config = buildConfig(server.url, {
      headers: { "x-opencode-session": "ses_catalog", "User-Agent": "modelmadoguchi-test" },
    });
    const { catalog, warnings } = catalogFor(config);
    const provider = providerOf(config);
    expect(await catalog.listIds(provider)).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(warnings).toEqual([]);
    expect(server.requests).toHaveLength(1);
    const request = server.requests[0];
    expect(request?.path).toBe("/go/v1/models");
    expect(request?.headers.get("authorization")).toBe("Bearer go-secret");
    expect(request?.headers.get("x-opencode-session")).toBe("ses_catalog");
    expect(request?.headers.get("user-agent")).toBe("modelmadoguchi-test");
  });

  test("returns protocol metadata for a model and follows catalog pagination", async () => {
    const server = mock((request) => {
      const after = new URLSearchParams(request.query).get("after");
      if (after === "page-1") {
        return jsonResponse({ data: [rawModel(sample("gem-a"))], has_more: false });
      }
      return jsonResponse({
        data: [rawModel(sample("chat-a")), rawModel(sample("embed-a"))],
        has_more: true,
        last_id: "page-1",
      });
    });
    const config = buildConfig(server.url);
    const { catalog } = catalogFor(config);
    const provider = providerOf(config);
    expect(await catalog.listIds(provider)).toEqual(["chat-a", "embed-a", "gem-a"]);
    expect(server.requests.map((request) => request.query)).toEqual(["", "?after=page-1"]);
    expect(await catalog.lookup(provider, "gem-a")).toEqual({
      id: "gem-a",
      type: "chat",
      recommendedApi: "interactions",
      protocols: {
        interactions: { baseUrl: "https://example.test/go/google/v1beta" },
        "generate-content": { baseUrl: "https://example.test/go/google/v1beta" },
      },
    });
    expect(server.requests).toHaveLength(2);
  });

  test("accepts a base_url that already ends in /v1", async () => {
    const server = mock(() => catalogResponse(SAMPLE_MODELS));
    const config = parseConfig(
      {
        auth: { api_keys: ["downstream-key"] },
        providers: {
          go: { kind: "auto", base_url: `${server.url}/go/v1`, api_key_env: "GO_KEY" },
        },
      },
      { env: ENV },
    ).config;
    const { catalog } = catalogFor(config);
    expect(await catalog.listIds(providerOf(config))).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(server.requests[0]?.path).toBe("/go/v1/models");
  });
});

describe("ModelCatalog routing cache", () => {
  test("refreshes on a lookup miss so newly added upstream models are routable", async () => {
    let models: ModelSpec[] = [sample("chat-a")];
    let now = 0;
    const server = mock(() => catalogResponse(models));
    const config = buildConfig(server.url);
    const { catalog } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.listIds(provider)).toEqual(["chat-a"]);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(1);
    models = [...models, { ...sample("resp-a"), id: "chat-b" }];
    expect(await catalog.lookup(provider, "chat-b")).toMatchObject({ id: "chat-b" });
    expect(server.requests).toHaveLength(2);
    expect(await catalog.lookup(provider, "missing")).toBeUndefined();
    expect(server.requests).toHaveLength(2);
    now += 5_001;
    expect(await catalog.lookup(provider, "missing")).toBeUndefined();
    expect(server.requests).toHaveLength(3);
  });

  test("refreshes routing metadata after the routing TTL when ttl_seconds is 0", async () => {
    const server = mock(() => catalogResponse(SAMPLE_MODELS));
    let now = 0;
    const config = buildConfig(server.url);
    const { catalog } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(1);
    now = ROUTING_CATALOG_TTL_MS + 1;
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(2);
  });
});

describe("ModelCatalog listing cache", () => {
  test("caches listing according to ttl_seconds", async () => {
    const server = mock(() => catalogResponse(SAMPLE_MODELS));
    let now = 0;
    const config = buildConfig(server.url, { discovery: { ttl_seconds: 300 } });
    const { catalog } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.listIds(provider)).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(await catalog.listIds(provider)).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(server.requests).toHaveLength(1);
    now = 301_000;
    expect(await catalog.listIds(provider)).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(server.requests).toHaveLength(2);
  });

  test("fetches once when a stale cache no longer contains the model", async () => {
    let now = 0;
    let models = [sample("chat-a")];
    const server = mock(() => catalogResponse(models));
    const config = buildConfig(server.url);
    const { catalog } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    models = [];
    now = ROUTING_CATALOG_TTL_MS + 1;
    expect(await catalog.lookup(provider, "chat-a")).toBeUndefined();
    expect(server.requests).toHaveLength(2);
  });
});

describe("ModelCatalog failures", () => {
  test("keeps the last catalog on fetch failure and reports catalog_unavailable without a cache", async () => {
    const state = new Map<string, boolean>([["fail", false]]);
    let now = 0;
    const server = mock(() =>
      state.get("fail") === true
        ? jsonResponse({ error: { message: "catalog down", type: "server_error" } }, 500)
        : catalogResponse(SAMPLE_MODELS),
    );
    const config = buildConfig(server.url);
    const { catalog, warnings } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    state.set("fail", true);
    now = ROUTING_CATALOG_TTL_MS + 1;
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings[0]).toContain("catalog down");
    expect(await catalog.listIds(provider)).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);

    const brokenConfig = buildConfig(server.url);
    const broken = catalogFor(brokenConfig);
    let caught: unknown;
    try {
      await broken.catalog.lookup(providerOf(brokenConfig), "chat-a");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GatewayError);
    if (caught instanceof GatewayError) {
      expect(caught.status).toBe(503);
      expect(caught.code).toBe("catalog_unavailable");
    }
    expect(broken.warnings[0]).toContain("catalog down");
  });

  test("skips listing and requests when the provider API key is missing or kind is not auto", async () => {
    const server = mock(() => catalogResponse(SAMPLE_MODELS));
    const config = buildConfig(server.url);
    const { catalog, warnings } = catalogFor(config, { env: {} });
    expect(await catalog.listIds(providerOf(config))).toEqual([]);
    expect(warnings).toEqual([]);
    expect(server.requests).toHaveLength(0);
    expect(await catalog.listIds({ ...providerOf(config), kind: "openai-chat" })).toEqual([]);
    expect(await catalog.lookup({ ...providerOf(config), kind: "openai-chat" }, "chat-a")).toBe(
      undefined,
    );
  });
});

describe("ModelCatalog malformed responses", () => {
  test("keeps the last catalog when a 200 response has no data array", async () => {
    const state = new Map<string, boolean>([["malformed", false]]);
    const server = mock(() =>
      state.get("malformed") === true
        ? jsonResponse({ object: "list" })
        : catalogResponse(SAMPLE_MODELS),
    );
    const config = buildConfig(server.url);
    const { catalog, warnings } = catalogFor(config);
    const provider = providerOf(config);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    state.set("malformed", true);
    expect(await catalog.listIds(provider)).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(warnings[0]).toContain("no data array");
  });
});

describe("ModelCatalog degraded catalog", () => {
  test("keeps a good catalog when a refresh has no native API metadata and recovers", async () => {
    const state = new Map<string, string>([["mode", "good"]]);
    let now = 0;
    const server = mock(() =>
      state.get("mode") === "degraded"
        ? jsonResponse({ object: "list", data: [{ id: "chat-a", name: "chat-a" }] })
        : catalogResponse(SAMPLE_MODELS),
    );
    const config = buildConfig(server.url);
    const { catalog, warnings } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    state.set("mode", "degraded");
    now = ROUTING_CATALOG_TTL_MS + 1;
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(warnings[0]).toContain("no native API metadata");
    expect(server.requests).toHaveLength(2);
    state.set("mode", "good");
    now += 5_001;
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(3);
  });
});

describe("ModelCatalog catalog auth fallback", () => {
  test("uses the public catalog when the API key cannot list models", async () => {
    const server = mock((request) =>
      request.headers.get("authorization") === null
        ? catalogResponse(SAMPLE_MODELS)
        : jsonResponse({ error: { message: "forbidden", type: "permission_error" } }, 403),
    );
    const config = buildConfig(server.url);
    const { catalog, warnings } = catalogFor(config);
    expect(await catalog.listIds(providerOf(config))).toEqual([
      "chat-a",
      "resp-a",
      "msg-a",
      "gem-a",
      "embed-a",
    ]);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]?.headers.get("authorization")).toBe("Bearer go-secret");
    expect(server.requests[1]?.headers.get("authorization")).toBeNull();
    expect(warnings[0]).toContain("rejected the API key");
  });
});

describe("ModelCatalog failure retry guard", () => {
  test("retries a failed catalog refresh only after a short guard", async () => {
    const state = new Map<string, boolean>([["fail", false]]);
    let now = 0;
    const server = mock(() =>
      state.get("fail") === true
        ? jsonResponse({ error: { message: "catalog down", type: "server_error" } }, 500)
        : catalogResponse(SAMPLE_MODELS),
    );
    const config = buildConfig(server.url);
    const { catalog } = catalogFor(config, { now: () => now });
    const provider = providerOf(config);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    state.set("fail", true);
    now = ROUTING_CATALOG_TTL_MS + 1;
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(2);
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(2);
    now += 5_001;
    expect(await catalog.lookup(provider, "chat-a")).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(3);
  });
});

describe("ModelCatalog concurrency", () => {
  test("deduplicates concurrent catalog fetches", async () => {
    const server = mock(async () => {
      await sleep(20);
      return catalogResponse(SAMPLE_MODELS);
    });
    const config = buildConfig(server.url);
    const { catalog } = catalogFor(config);
    const provider = providerOf(config);
    const [first, second] = await Promise.all([
      catalog.lookup(provider, "chat-a"),
      catalog.lookup(provider, "chat-a"),
    ]);
    expect(first).toMatchObject({ id: "chat-a" });
    expect(second).toMatchObject({ id: "chat-a" });
    expect(server.requests).toHaveLength(1);
  });
});
