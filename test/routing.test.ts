import { describe, expect, test } from "bun:test";
import { type Config, parseConfig, type ProviderConfig } from "../src/config/schema";
import { GatewayError } from "../src/errors";
import {
  createResolvedTarget,
  listModelIds,
  missingApiKeyWarnings,
  resolveApiKey,
  resolveModel,
} from "../src/routing/resolve";
import type { RouteTarget } from "../src/routing/types";

const NO_ENV: Readonly<Record<string, string | undefined>> = {};

function buildConfig(): Config {
  const result = parseConfig(
    {
      auth: { api_keys: ["downstream-key"] },
      providers: {
        openai: { kind: "openai-chat", api_key_env: "OPENAI_API_KEY" },
        anthropic: { kind: "anthropic", api_key_env: "ANTHROPIC_API_KEY" },
        local: { kind: "openai-responses" },
        fast: { kind: "google" },
      },
      models: {
        fast: { target: "openai/gpt-fast" },
        claude: { target: "anthropic/claude-x" },
      },
    },
    { env: NO_ENV },
  );
  return result.config;
}

function makeProvider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: "mock",
    kind: "openai-chat",
    baseUrl: "http://127.0.0.1:1/v1",
    headers: {},
    timeoutMs: 1000,
    maxTokensField: "max_completion_tokens",
    anthropicVersion: "2023-06-01",
    sendSamplingParams: true,
    defaultMaxTokens: 8192,
    ...overrides,
  };
}

function providerOf(config: Config, name: string): ProviderConfig {
  const found = config.providers[name];
  if (found === undefined) throw new Error(`test setup: provider ${name} missing`);
  return found;
}

function routingError(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error("Expected a GatewayError to be thrown");
}

describe("resolveModel", () => {
  const config = buildConfig();

  test("resolves a configured alias to its provider and upstream model", () => {
    const targets = resolveModel("fast", config);
    expect(targets).toHaveLength(1);
    expect(targets).toEqual([
      {
        providerName: "openai",
        provider: providerOf(config, "openai"),
        model: "gpt-fast",
      },
    ]);
    expect(targets[0]?.provider).toBe(providerOf(config, "openai"));
  });

  test("resolves a direct provider/model string", () => {
    const targets = resolveModel("openai/gpt-4o", config);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.providerName).toBe("openai");
    expect(targets[0]?.model).toBe("gpt-4o");
  });

  test("splits on the first slash so model ids may contain slashes", () => {
    expect(resolveModel("openai/org/model-v2", config)[0]?.model).toBe("org/model-v2");
    expect(resolveModel("local/any-model", config)[0]?.providerName).toBe("local");
  });

  test("prefers aliases over providers with the same name", () => {
    const targets = resolveModel("fast", config);
    expect(targets[0]?.providerName).toBe("openai");
    expect(targets[0]?.model).toBe("gpt-fast");
  });

  test("trims surrounding whitespace", () => {
    expect(resolveModel("  fast  ", config)[0]?.model).toBe("gpt-fast");
    expect(resolveModel(" openai/gpt-4o ", config)[0]?.model).toBe("gpt-4o");
  });

  test("throws model_not_found for unknown models and providers", () => {
    for (const model of ["gpt-4o", "unknown/model", "nope/a/b", "", "   "]) {
      const error = routingError(() => resolveModel(model, config));
      expect(error.status).toBe(404);
      expect(error.type).toBe("invalid_request_error");
      expect(error.code).toBe("model_not_found");
      expect(error.message).toContain(model);
    }
  });

  test("rejects empty provider or model segments", () => {
    for (const model of ["openai/", "/gpt-4o", "/"]) {
      const error = routingError(() => resolveModel(model, config));
      expect(error.status).toBe(404);
      expect(error.code).toBe("model_not_found");
    }
  });
});

describe("resolveApiKey", () => {
  test("returns undefined when the provider has no api_key_env", () => {
    const provider = makeProvider();
    expect(resolveApiKey(provider, {})).toBeUndefined();
  });

  test("reads the configured environment variable", () => {
    const provider = makeProvider({ apiKeyEnv: "MOCK_KEY" });
    expect(resolveApiKey(provider, { MOCK_KEY: "secret" })).toBe("secret");
  });

  test("throws upstream_api_key_missing when the variable is unset or empty", () => {
    const provider = makeProvider({ apiKeyEnv: "MOCK_KEY" });
    for (const env of [NO_ENV, { MOCK_KEY: "" }]) {
      const error = routingError(() => resolveApiKey(provider, env));
      expect(error.status).toBe(500);
      expect(error.type).toBe("server_error");
      expect(error.code).toBe("upstream_api_key_missing");
      expect(error.message).toContain("MOCK_KEY");
      expect(error.message).toContain('provider "mock"');
    }
  });
});

describe("createResolvedTarget", () => {
  const provider = makeProvider({ apiKeyEnv: "MOCK_KEY" });
  const route: RouteTarget = { providerName: "mock", provider, model: "m" };

  test("attaches the resolved API key", () => {
    const target = createResolvedTarget(route, { MOCK_KEY: "secret" });
    expect(target).toEqual({ providerName: "mock", provider, model: "m", apiKey: "secret" });
  });

  test("omits apiKey when the provider does not need one", () => {
    const target = createResolvedTarget(
      { providerName: "mock", provider: makeProvider(), model: "m" },
      {},
    );
    expect("apiKey" in target).toBe(false);
    expect(target.model).toBe("m");
  });

  test("propagates missing-key errors", () => {
    const error = routingError(() => createResolvedTarget(route, {}));
    expect(error.code).toBe("upstream_api_key_missing");
  });
});

describe("missingApiKeyWarnings", () => {
  const config = buildConfig();

  test("warns for each provider with an unset key variable", () => {
    expect(missingApiKeyWarnings(config, {})).toEqual([
      'Provider "openai" expects API key in OPENAI_API_KEY, but it is not set.',
      'Provider "anthropic" expects API key in ANTHROPIC_API_KEY, but it is not set.',
    ]);
  });

  test("omits warnings once the variables are set", () => {
    expect(missingApiKeyWarnings(config, { OPENAI_API_KEY: "a", ANTHROPIC_API_KEY: "b" })).toEqual(
      [],
    );
  });

  test("treats empty values as missing", () => {
    expect(missingApiKeyWarnings(config, { OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "b" })).toEqual([
      'Provider "openai" expects API key in OPENAI_API_KEY, but it is not set.',
    ]);
  });
});

describe("listModelIds", () => {
  test("lists aliases first, then targets, without duplicates", () => {
    const config = buildConfig();
    expect(listModelIds(config)).toEqual([
      "fast",
      "claude",
      "openai/gpt-fast",
      "anthropic/claude-x",
    ]);
  });

  test("deduplicates an alias equal to its target and shared targets", () => {
    const config = parseConfig(
      {
        auth: { api_keys: ["k"] },
        providers: { p: { kind: "google" } },
        models: {
          "p/m": { target: "p/m" },
          one: { target: "p/shared" },
          two: { target: "p/shared" },
        },
      },
      { env: NO_ENV },
    ).config;
    expect(listModelIds(config)).toEqual(["p/m", "one", "two", "p/shared"]);
  });

  test("returns an empty list when no models are configured", () => {
    const config = parseConfig({ auth: { api_keys: ["k"] } }, { env: NO_ENV }).config;
    expect(listModelIds(config)).toEqual([]);
  });

  test("appends discovered ids after configured ids without duplicates", () => {
    const config = buildConfig();
    expect(
      listModelIds(config, [
        "openai/gpt-fast",
        "openai/gpt-new",
        "anthropic/claude-new",
        "openai/gpt-new",
      ]),
    ).toEqual([
      "fast",
      "claude",
      "openai/gpt-fast",
      "anthropic/claude-x",
      "openai/gpt-new",
      "anthropic/claude-new",
    ]);
  });
});
