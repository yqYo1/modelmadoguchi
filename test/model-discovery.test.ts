import { afterEach, describe, expect, test } from "bun:test";
import { type Config, parseConfig } from "../src/config/schema";
import { ModelDiscovery } from "../src/routing/discovery";
import type { Logger } from "../src/server/log";
import {
  jsonResponse,
  type MockHandler,
  type MockServer,
  type RecordedRequest,
  sleep,
  startMockServer,
} from "./helpers/mock-upstream";

const ENV: Readonly<Record<string, string>> = {
  OA_KEY: "sk-openai",
  ANTHROPIC_KEY: "sk-anthropic",
  GOOGLE_KEY: "goog-key",
};

const servers: MockServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function mock(handler: MockHandler): MockServer {
  const server = startMockServer(handler);
  servers.push(server);
  return server;
}

function providersFor(baseUrl: string): Record<string, unknown> {
  return {
    oa: { kind: "openai-chat", base_url: `${baseUrl}/openai/v1`, api_key_env: "OA_KEY" },
    claude: { kind: "anthropic", base_url: `${baseUrl}/anthropic`, api_key_env: "ANTHROPIC_KEY" },
    gemini: { kind: "google", base_url: `${baseUrl}/google/v1beta`, api_key_env: "GOOGLE_KEY" },
  };
}

interface ConfigOptions {
  providers?: Record<string, unknown>;
  discovery?: Record<string, unknown>;
}

function buildConfig(baseUrl: string, options: ConfigOptions = {}): Config {
  const result = parseConfig(
    {
      auth: { api_keys: ["downstream-key"] },
      providers: options.providers ?? providersFor(baseUrl),
      ...(options.discovery === undefined ? {} : { discovery: options.discovery }),
    },
    { env: ENV },
  );
  return result.config;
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

function requestFor(server: MockServer, path: string): RecordedRequest {
  const found = server.requests.find((request) => request.path === path);
  if (found === undefined) throw new Error(`no request recorded for ${path}`);
  return found;
}

function discoveryFor(
  config: Config,
  options: { env?: Readonly<Record<string, string | undefined>>; now?: () => number } = {},
): { discovery: ModelDiscovery; warnings: string[] } {
  const { logger, warnings } = captureLogger();
  const discovery = new ModelDiscovery({
    config,
    env: options.env ?? ENV,
    now: options.now ?? (() => 0),
    logger,
  });
  return { discovery, warnings };
}

function modelsHandler(routes: Readonly<Record<string, () => Response>>): MockHandler {
  return (request) => {
    const handler = routes[request.path];
    if (handler === undefined) {
      return jsonResponse({ error: { message: `unexpected path ${request.path}` } }, 404);
    }
    return handler();
  };
}

describe("ModelDiscovery basic listing", () => {
  test("lists models from every provider as provider/model ids", async () => {
    const server = mock(
      modelsHandler({
        "/openai/v1/models": () => jsonResponse({ data: [{ id: "gpt-a" }, { id: "gpt-b" }] }),
        "/anthropic/models": () => jsonResponse({ data: [{ id: "claude-a" }], has_more: false }),
        "/google/v1beta/models": () => jsonResponse({ models: [{ name: "models/gemini-a" }] }),
      }),
    );
    const { discovery, warnings } = discoveryFor(buildConfig(server.url));
    expect(await discovery.list()).toEqual([
      "oa/gpt-a",
      "oa/gpt-b",
      "claude/claude-a",
      "gemini/gemini-a",
    ]);
    expect(warnings).toEqual([]);
    expect(server.requests).toHaveLength(3);
    expect(requestFor(server, "/openai/v1/models").headers.get("authorization")).toBe(
      "Bearer sk-openai",
    );
    expect(requestFor(server, "/anthropic/models").headers.get("x-api-key")).toBe("sk-anthropic");
    expect(requestFor(server, "/anthropic/models").headers.get("anthropic-version")).toBe(
      "2023-06-01",
    );
    expect(requestFor(server, "/google/v1beta/models").headers.get("x-goog-api-key")).toBe(
      "goog-key",
    );
  });

  test("returns no ids and makes no requests when no providers are configured", async () => {
    const config = parseConfig({ auth: { api_keys: ["k"] } }, { env: ENV }).config;
    const { discovery, warnings } = discoveryFor(config);
    expect(await discovery.list()).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("ModelDiscovery pagination", () => {
  test("follows Anthropic after_id and Google pageToken cursors", async () => {
    const server = mock((request) => {
      const params = new URLSearchParams(request.query);
      if (request.path === "/anthropic/models") {
        return params.get("after_id") === "claude-2"
          ? jsonResponse({ data: [{ id: "claude-3" }], has_more: false })
          : jsonResponse({
              data: [{ id: "claude-1" }, { id: "claude-2" }],
              has_more: true,
              last_id: "claude-2",
            });
      }
      if (request.path === "/google/v1beta/models") {
        return params.get("pageToken") === "g2"
          ? jsonResponse({ models: [{ name: "models/gemini-2" }] })
          : jsonResponse({
              models: [{ name: "models/gemini-1" }],
              nextPageToken: "g2",
            });
      }
      return jsonResponse({ error: { message: "unexpected" } }, 404);
    });
    const config = buildConfig(server.url, {
      providers: {
        claude: providersFor(server.url).claude,
        gemini: providersFor(server.url).gemini,
      },
    });
    const { discovery } = discoveryFor(config);
    expect(await discovery.list()).toEqual([
      "claude/claude-1",
      "claude/claude-2",
      "claude/claude-3",
      "gemini/gemini-1",
      "gemini/gemini-2",
    ]);
    const anthropicQueries = server.requests
      .filter((request) => request.path === "/anthropic/models")
      .map((request) => request.query);
    expect(anthropicQueries).toEqual(["?limit=1000", "?limit=1000&after_id=claude-2"]);
    const googleQueries = server.requests
      .filter((request) => request.path === "/google/v1beta/models")
      .map((request) => request.query);
    expect(googleQueries).toEqual(["?pageSize=1000", "?pageSize=1000&pageToken=g2"]);
  });

  test("deduplicates ids across pages and stops on a repeated cursor", async () => {
    const server = mock((request) => {
      const params = new URLSearchParams(request.query);
      if (params.get("pageToken") === "loop") {
        return jsonResponse({
          models: [{ name: "models/b" }, { name: "models/c" }],
          nextPageToken: "loop",
        });
      }
      return jsonResponse({
        models: [{ name: "models/a" }, { name: "models/a" }, { name: "models/b" }],
        nextPageToken: "loop",
      });
    });
    const config = buildConfig(server.url, {
      providers: { gemini: providersFor(server.url).gemini },
    });
    const { discovery } = discoveryFor(config);
    expect(await discovery.list()).toEqual(["gemini/a", "gemini/b", "gemini/c"]);
    expect(server.requests).toHaveLength(2);
  });
});

describe("ModelDiscovery configuration and failures", () => {
  test("skips discovery entirely when enabled is false", async () => {
    const server = mock(() => jsonResponse({ data: [{ id: "a" }] }));
    const config = buildConfig(server.url, { discovery: { enabled: false } });
    const { discovery, warnings } = discoveryFor(config);
    expect(await discovery.list()).toEqual([]);
    expect(warnings).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("skips a provider with discover_models = false", async () => {
    const server = mock(() => jsonResponse({ data: [{ id: "gpt-a" }] }));
    const config = buildConfig(server.url, {
      providers: {
        oa: {
          kind: "openai-chat",
          base_url: `${server.url}/openai/v1`,
          api_key_env: "OA_KEY",
          discover_models: false,
        },
      },
    });
    const { discovery } = discoveryFor(config);
    expect(await discovery.list()).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("returns the other providers' models when one model list fails", async () => {
    const server = mock(
      modelsHandler({
        "/openai/v1/models": () =>
          jsonResponse({ error: { message: "boom", type: "server_error", code: "boom" } }, 500),
        "/anthropic/models": () => jsonResponse({ data: [{ id: "claude-a" }], has_more: false }),
      }),
    );
    const config = buildConfig(server.url, {
      providers: {
        oa: providersFor(server.url).oa,
        claude: providersFor(server.url).claude,
      },
    });
    const { discovery, warnings } = discoveryFor(config);
    expect(await discovery.list()).toEqual(["claude/claude-a"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('provider "oa"');
    expect(warnings[0]).toContain("boom");
  });

  test("skips a provider whose API key environment variable is unset", async () => {
    const server = mock(() => jsonResponse({ data: [{ id: "a" }] }));
    const config = buildConfig(server.url, {
      providers: { oa: providersFor(server.url).oa },
    });
    const { discovery, warnings } = discoveryFor(config, { env: {} });
    expect(await discovery.list()).toEqual([]);
    expect(warnings).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("times out slow model lists using discovery.timeout_ms", async () => {
    const server = mock(async () => {
      await sleep(100);
      return jsonResponse({ data: [{ id: "a" }] });
    });
    const config = buildConfig(server.url, {
      providers: { oa: providersFor(server.url).oa },
      discovery: { timeout_ms: 20 },
    });
    const { discovery, warnings } = discoveryFor(config);
    expect(await discovery.list()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("timed out");
  });
});

describe("ModelDiscovery caching", () => {
  test("fetches fresh lists on every call by default", async () => {
    const models = ["a"];
    const server = mock(() => jsonResponse({ data: models.map((id) => ({ id })) }));
    const config = buildConfig(server.url, {
      providers: { oa: providersFor(server.url).oa },
    });
    const { discovery } = discoveryFor(config);
    expect(await discovery.list()).toEqual(["oa/a"]);
    models.push("b");
    expect(await discovery.list()).toEqual(["oa/a", "oa/b"]);
    expect(server.requests).toHaveLength(2);
  });

  test("caches per provider for ttl_seconds and refreshes after expiry", async () => {
    const models = ["a"];
    let now = 1000;
    const server = mock(() => jsonResponse({ data: models.map((id) => ({ id })) }));
    const config = buildConfig(server.url, {
      providers: { oa: providersFor(server.url).oa },
      discovery: { ttl_seconds: 60 },
    });
    const { discovery } = discoveryFor(config, { now: () => now });
    expect(await discovery.list()).toEqual(["oa/a"]);
    models.push("b");
    expect(await discovery.list()).toEqual(["oa/a"]);
    expect(server.requests).toHaveLength(1);
    now += 60_000;
    expect(await discovery.list()).toEqual(["oa/a", "oa/b"]);
    expect(server.requests).toHaveLength(2);
  });

  test("serves stale cached models when a refresh fails", async () => {
    const state = { fail: false };
    let now = 1000;
    const server = mock(() =>
      state.fail
        ? jsonResponse({ error: { message: "down", type: "server_error" } }, 503)
        : jsonResponse({ data: [{ id: "a" }] }),
    );
    const config = buildConfig(server.url, {
      providers: { oa: providersFor(server.url).oa },
      discovery: { ttl_seconds: 60 },
    });
    const { discovery, warnings } = discoveryFor(config, { now: () => now });
    expect(await discovery.list()).toEqual(["oa/a"]);
    state.fail = true;
    now += 60_000;
    expect(await discovery.list()).toEqual(["oa/a"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('provider "oa"');
    expect(await discovery.list()).toEqual(["oa/a"]);
    expect(server.requests).toHaveLength(2);
  });

  test("deduplicates concurrent list calls into one upstream request per provider", async () => {
    const server = mock(async () => {
      await sleep(20);
      return jsonResponse({ data: [{ id: "a" }] });
    });
    const config = buildConfig(server.url, {
      providers: { oa: providersFor(server.url).oa },
    });
    const { discovery } = discoveryFor(config);
    const [first, second] = await Promise.all([discovery.list(), discovery.list()]);
    expect(first).toEqual(["oa/a"]);
    expect(second).toEqual(["oa/a"]);
    expect(server.requests).toHaveLength(1);
  });
});

describe("ModelDiscovery for auto providers", () => {
  function autoProvider(
    baseUrl: string,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      kind: "auto",
      base_url: `${baseUrl}/go`,
      api_key_env: "OA_KEY",
      ...extra,
    };
  }

  function catalogResponse(baseUrl: string): Response {
    return jsonResponse({
      object: "list",
      data: [
        {
          id: "chat-a",
          type: "chat",
          recommended_api: "chat-completions",
          api: { "chat-completions": { base_url: `${baseUrl}/go/openai/v1` } },
        },
        {
          id: "embed-a",
          type: "embedding",
          recommended_api: "embeddings",
          api: { embeddings: { base_url: `${baseUrl}/go/openai/v1` } },
        },
        {
          id: "decision-a",
          type: "decision",
          recommended_api: "systemone",
          api: { systemone: { base_url: `${baseUrl}/go/systemone/v1` } },
        },
      ],
    });
  }

  test("lists catalog models that have a supported native protocol", async () => {
    const server = mock(() => catalogResponse(server.url));
    const config = buildConfig(server.url, { providers: { go: autoProvider(server.url) } });
    const { discovery, warnings } = discoveryFor(config);
    expect(await discovery.list()).toEqual(["go/chat-a", "go/embed-a"]);
    expect(warnings).toEqual([]);
    expect(server.requests).toHaveLength(1);
    expect(requestFor(server, "/go/v1/models").headers.get("authorization")).toBe(
      "Bearer sk-openai",
    );
  });

  test("honours discover_models = false and missing API keys for auto providers", async () => {
    const server = mock(() => catalogResponse(server.url));
    const disabled = buildConfig(server.url, {
      providers: { go: autoProvider(server.url, { discover_models: false }) },
    });
    expect(await discoveryFor(disabled).discovery.list()).toEqual([]);
    expect(server.requests).toHaveLength(0);

    const noKey = buildConfig(server.url, { providers: { go: autoProvider(server.url) } });
    expect(await discoveryFor(noKey, { env: {} }).discovery.list()).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });

  test("logs a warning and returns no ids when the auto catalog fails", async () => {
    const server = mock(() =>
      jsonResponse({ error: { message: "catalog down", type: "server_error" } }, 500),
    );
    const config = buildConfig(server.url, { providers: { go: autoProvider(server.url) } });
    const { discovery, warnings } = discoveryFor(config);
    expect(await discovery.list()).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('provider "go"');
    expect(warnings[0]).toContain("catalog down");
  });
});
