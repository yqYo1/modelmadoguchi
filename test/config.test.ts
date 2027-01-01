import { describe, expect, test } from "bun:test";
import {
  type Config,
  type ConfigParseResult,
  ConfigError,
  parseConfig,
  type ProviderConfig,
} from "../src/config/schema";

const NO_ENV: Readonly<Record<string, string | undefined>> = {};
const AUTH = { api_keys: ["downstream-key"] };

function parse(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>> = NO_ENV,
): ConfigParseResult {
  return parseConfig(raw, { env });
}

function configError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("Expected a ConfigError to be thrown");
}

function providerOf(config: Config, name: string): ProviderConfig {
  const found = config.providers[name];
  if (found === undefined) throw new Error(`test setup: provider ${name} missing`);
  return found;
}

function rawProvider(provider: unknown): Record<string, unknown> {
  return { auth: AUTH, providers: { p: provider } };
}

function provider(raw: Record<string, unknown>, name = "p"): ProviderConfig {
  return providerOf(parse(raw).config, name);
}

describe("parseConfig defaults", () => {
  test("applies server, responses, auth and collection defaults", () => {
    const result = parse({ auth: AUTH });
    expect(result.warnings).toEqual([]);
    expect(result.config.server).toEqual({ host: "127.0.0.1", port: 8787 });
    expect(result.config.auth).toEqual({ apiKeys: ["downstream-key"] });
    expect(result.config.providers).toEqual({});
    expect(result.config.models).toEqual({});
    expect(result.config.responses).toEqual({ ttlSeconds: 3600, maxEntries: 1000 });
    expect(result.config.discovery).toEqual({ enabled: true, ttlSeconds: 0, timeoutMs: 10_000 });
    expect(result.config.requestHeaders).toEqual({ forward: true, exclude: [] });
    expect(result.config.headerRules).toEqual([]);
  });

  test("defaults each provider kind", () => {
    const raw = {
      auth: AUTH,
      providers: {
        chat: { kind: "openai-chat" },
        responses: { kind: "openai-responses" },
        claude: { kind: "anthropic" },
        gemini: { kind: "google" },
        auto: { kind: "auto" },
      },
    };
    const chat = provider(raw, "chat");
    expect(chat.name).toBe("chat");
    expect(chat.kind).toBe("openai-chat");
    expect(chat.baseUrl).toBe("https://api.openai.com/v1");
    expect(chat.headers).toEqual({});
    expect(chat.timeoutMs).toBe(120_000);
    expect(chat.discoverModels).toBe(true);
    expect(chat.maxTokensField).toBe("max_completion_tokens");
    expect(chat.apiKeyEnv).toBeUndefined();
    expect(provider(raw, "responses").baseUrl).toBe("https://api.openai.com/v1");
    expect(provider(raw, "claude").baseUrl).toBe("https://api.anthropic.com/v1");
    expect(provider(raw, "claude").anthropicVersion).toBe("2023-06-01");
    expect(provider(raw, "claude").sendSamplingParams).toBe(true);
    expect(provider(raw, "claude").defaultMaxTokens).toBe(8192);
    expect(provider(raw, "gemini").baseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    expect(provider(raw, "auto").kind).toBe("auto");
    expect(provider(raw, "auto").baseUrl).toBe("https://opencode.ai/inference/go");
  });
});

describe("parseConfig overrides", () => {
  test("applies server, responses and provider overrides", () => {
    const raw = {
      auth: AUTH,
      providers: {
        chat: {
          kind: "openai-chat",
          base_url: "http://localhost:9000/v1///",
          api_key_env: "MY_KEY",
          headers: { "x-org": "acme" },
          timeout_ms: 5000,
          max_tokens_field: "max_tokens",
        },
        claude: {
          kind: "anthropic",
          anthropic_version: "2026-10-21",
          send_sampling_params: false,
          default_max_tokens: 4096,
        },
      },
      server: { host: "0.0.0.0", port: 3000 },
      responses: { ttl_seconds: 60, max_entries: 5 },
    };
    const chat = provider(raw, "chat");
    expect(chat.baseUrl).toBe("http://localhost:9000/v1");
    expect(chat.apiKeyEnv).toBe("MY_KEY");
    expect(chat.headers).toEqual({ "x-org": "acme" });
    expect(chat.timeoutMs).toBe(5000);
    expect(chat.maxTokensField).toBe("max_tokens");
    const claude = provider(raw, "claude");
    expect(claude.anthropicVersion).toBe("2026-10-21");
    expect(claude.sendSamplingParams).toBe(false);
    expect(claude.defaultMaxTokens).toBe(4096);
    const result = parse(raw);
    expect(result.config.server).toEqual({ host: "0.0.0.0", port: 3000 });
    expect(result.config.responses).toEqual({ ttlSeconds: 60, maxEntries: 5 });
  });

  test("parses model aliases and trims targets", () => {
    const raw = {
      auth: AUTH,
      providers: { p: { kind: "openai-chat" } },
      models: { fast: { target: "  p/gpt-fast  " } },
    };
    expect(parse(raw).config.models).toEqual({ fast: { alias: "fast", target: "p/gpt-fast" } });
  });

  test("applies discovery settings and provider discover_models", () => {
    const raw = {
      auth: AUTH,
      providers: { p: { kind: "openai-chat", discover_models: false } },
      discovery: { enabled: false, ttl_seconds: 120, timeout_ms: 2500 },
    };
    const result = parse(raw);
    expect(result.warnings).toEqual([]);
    expect(result.config.discovery).toEqual({ enabled: false, ttlSeconds: 120, timeoutMs: 2500 });
    expect(providerOf(result.config, "p").discoverModels).toBe(false);
  });
});

describe("parseConfig unknown-key warnings", () => {
  test("warns and ignores unknown keys at every level", () => {
    const raw = {
      extra_root: true,
      server: { host: "h", extra_server: true },
      auth: { api_keys: ["k"], extra_auth: true },
      providers: { p: { kind: "openai-chat", extra_provider: true } },
      models: { m: { target: "p/model", extra_model: true } },
      responses: { extra_responses: true },
    };
    const result = parse(raw);
    expect(result.warnings).toEqual([
      'Unsupported config key "extra_root" ignored.',
      'Unsupported config key "server.extra_server" ignored.',
      'Unsupported config key "auth.extra_auth" ignored.',
      'Unsupported config key "providers.p.extra_provider" ignored.',
      'Unsupported config key "models.m.extra_model" ignored.',
      'Unsupported config key "responses.extra_responses" ignored.',
    ]);
    expect(result.config.server.host).toBe("h");
    expect(result.config.models.m).toEqual({ alias: "m", target: "p/model" });
  });

  test("warns about keys that do not apply to a provider kind", () => {
    const raw = {
      auth: AUTH,
      providers: {
        chat: { kind: "openai-chat", anthropic_version: "2023-06-01", default_max_tokens: 10 },
        responses: { kind: "openai-responses", max_tokens_field: "max_tokens" },
        claude: { kind: "anthropic", max_tokens_field: "max_tokens" },
        gemini: { kind: "google", send_sampling_params: false },
      },
    };
    const result = parse(raw);
    expect(result.warnings).toEqual([
      'Unsupported config key "providers.chat.anthropic_version" ignored.',
      'Unsupported config key "providers.chat.default_max_tokens" ignored.',
      'Unsupported config key "providers.responses.max_tokens_field" ignored.',
      'Unsupported config key "providers.claude.max_tokens_field" ignored.',
      'Unsupported config key "providers.gemini.send_sampling_params" ignored.',
    ]);
    expect(providerOf(result.config, "chat").anthropicVersion).toBe("2023-06-01");
    expect(providerOf(result.config, "responses").maxTokensField).toBe("max_completion_tokens");
  });

  test("accepts a fallbacks key with a warning instead of failing", () => {
    const result = parse({ auth: AUTH, fallbacks: { x: ["y"] } });
    expect(result.warnings).toEqual(['Unsupported config key "fallbacks" ignored.']);
    expect(result.config.auth.apiKeys).toEqual(["downstream-key"]);
  });

  test("warns about unknown discovery keys and ignores them", () => {
    const result = parse({ auth: AUTH, discovery: { enabled: true, extra: 1 } });
    expect(result.warnings).toEqual(['Unsupported config key "discovery.extra" ignored.']);
    expect(result.config.discovery?.enabled).toBe(true);
  });
});

describe("parseConfig auto provider options", () => {
  test("accepts kind-specific options for auto providers", () => {
    const result = parse({
      auth: AUTH,
      providers: {
        go: {
          kind: "auto",
          base_url: "https://example.test/go",
          max_tokens_field: "max_tokens",
          anthropic_version: "2024-01-01",
          send_sampling_params: false,
          default_max_tokens: 10,
        },
      },
    });
    expect(result.warnings).toEqual([]);
    const go = providerOf(result.config, "go");
    expect(go.kind).toBe("auto");
    expect(go.baseUrl).toBe("https://example.test/go");
    expect(go.maxTokensField).toBe("max_tokens");
    expect(go.anthropicVersion).toBe("2024-01-01");
    expect(go.sendSamplingParams).toBe(false);
    expect(go.defaultMaxTokens).toBe(10);
  });
});

describe("parseConfig auth and environment keys", () => {
  test("reads MODELMADOGUCHI_API_KEYS and trims entries", () => {
    const result = parse({}, { MODELMADOGUCHI_API_KEYS: " a, b ,,c " });
    expect(result.config.auth.apiKeys).toEqual(["a", "b", "c"]);
  });

  test("environment keys win over config keys", () => {
    const result = parse(
      { auth: { api_keys: ["from-config"] } },
      { MODELMADOGUCHI_API_KEYS: "from-env-1,from-env-2" },
    );
    expect(result.config.auth.apiKeys).toEqual(["from-env-1", "from-env-2"]);
  });

  test("falls back to config keys when the environment value is empty", () => {
    expect(parse({ auth: AUTH }, { MODELMADOGUCHI_API_KEYS: "" }).config.auth.apiKeys).toEqual([
      "downstream-key",
    ]);
    expect(parse({ auth: AUTH }, { MODELMADOGUCHI_API_KEYS: " , " }).config.auth.apiKeys).toEqual([
      "downstream-key",
    ]);
  });

  test("trims and filters config keys", () => {
    const result = parse({ auth: { api_keys: [" a ", "", "   ", "b"] } });
    expect(result.config.auth.apiKeys).toEqual(["a", "b"]);
  });

  test("fails when no downstream keys are configured", () => {
    const error = configError(() => parse({}));
    expect(error.message).toBe(
      "No downstream API keys configured. Set [auth] api_keys or MODELMADOGUCHI_API_KEYS.",
    );
  });

  test("ignores an auth table with only blank keys", () => {
    const error = configError(() => parse({ auth: { api_keys: [" ", ""] } }));
    expect(error.message).toContain("No downstream API keys configured");
  });
});

describe("parseConfig invalid root, server and auth values", () => {
  test("rejects non-object roots", () => {
    expect(configError(() => parse("nope")).message).toBe("config must be a table/object");
    expect(configError(() => parse(null)).message).toBe("config must be a table/object");
    expect(configError(() => parse([])).message).toBe("config must be a table/object");
  });

  test("rejects invalid server values", () => {
    expect(configError(() => parse({ auth: AUTH, server: "x" })).message).toBe(
      "server must be a table/object",
    );
    expect(configError(() => parse({ auth: AUTH, server: { host: 1 } })).message).toBe(
      "server.host must be a string",
    );
    expect(configError(() => parse({ auth: AUTH, server: { port: "8787" } })).message).toBe(
      "server.port must be a number",
    );
    for (const port of [0, 70000, 1.5, -1]) {
      expect(configError(() => parse({ auth: AUTH, server: { port } })).message).toBe(
        "server.port must be an integer between 1 and 65535",
      );
    }
  });

  test("rejects invalid auth values", () => {
    expect(configError(() => parse({ auth: "x" })).message).toBe("auth must be a table/object");
    expect(configError(() => parse({ auth: { api_keys: "k" } })).message).toBe(
      "auth.api_keys must be an array of strings",
    );
    expect(configError(() => parse({ auth: { api_keys: ["k", 1] } })).message).toBe(
      "auth.api_keys must be an array of strings",
    );
  });
});

describe("parseConfig invalid provider tables", () => {
  test("rejects malformed provider tables", () => {
    expect(configError(() => parse({ auth: AUTH, providers: "x" })).message).toBe(
      "providers must be a table/object",
    );
    expect(configError(() => parse({ auth: AUTH, providers: { p: "x" } })).message).toBe(
      "providers.p must be a table/object",
    );
    expect(
      configError(() => parse({ auth: AUTH, providers: { "a/b": { kind: "google" } } })).message,
    ).toBe('Provider name "a/b" must not contain "/"');
    expect(
      configError(() => parse({ auth: AUTH, providers: { " ": { kind: "google" } } })).message,
    ).toBe("Provider name must not be empty");
  });

  test("requires a valid provider kind", () => {
    expect(configError(() => parse(rawProvider({}))).message).toBe("providers.p.kind is required");
    expect(configError(() => parse(rawProvider({ kind: 1 }))).message).toBe(
      "providers.p.kind must be a string",
    );
    expect(configError(() => parse(rawProvider({ kind: "unknown" }))).message).toBe(
      "providers.p.kind must be one of: openai-chat, openai-responses, anthropic, google, auto",
    );
  });
});

describe("parseConfig invalid provider options", () => {
  test("rejects invalid base_url, headers and timeout", () => {
    expect(configError(() => parse(rawProvider({ kind: "google", base_url: 1 }))).message).toBe(
      "providers.p.base_url must be a string",
    );
    expect(configError(() => parse(rawProvider({ kind: "google", base_url: "  " }))).message).toBe(
      "base_url must not be empty",
    );
    expect(configError(() => parse(rawProvider({ kind: "google", headers: [] }))).message).toBe(
      "providers.p.headers must be a table of strings",
    );
    expect(
      configError(() => parse(rawProvider({ kind: "google", headers: { "x-a": 1 } }))).message,
    ).toBe("providers.p.headers.x-a must be a string");
    expect(configError(() => parse(rawProvider({ kind: "google", timeout_ms: "5" }))).message).toBe(
      "providers.p.timeout_ms must be a number",
    );
    for (const timeout of [0, -5]) {
      expect(
        configError(() => parse(rawProvider({ kind: "google", timeout_ms: timeout }))).message,
      ).toBe("providers.p.timeout_ms must be a positive number");
    }
  });

  test("rejects invalid openai-chat max_tokens_field", () => {
    const raw = rawProvider({ kind: "openai-chat", max_tokens_field: "bogus" });
    expect(configError(() => parse(raw)).message).toBe(
      'providers.p.max_tokens_field must be "max_tokens" or "max_completion_tokens"',
    );
  });

  test("rejects invalid anthropic options", () => {
    expect(
      configError(() => parse(rawProvider({ kind: "anthropic", anthropic_version: 1 }))).message,
    ).toBe("providers.p.anthropic_version must be a string");
    expect(
      configError(() => parse(rawProvider({ kind: "anthropic", send_sampling_params: "yes" })))
        .message,
    ).toBe("providers.p.send_sampling_params must be a boolean");
    expect(
      configError(() => parse(rawProvider({ kind: "anthropic", default_max_tokens: "x" }))).message,
    ).toBe("providers.p.default_max_tokens must be a number");
    for (const maxTokens of [-1, 1.5]) {
      const raw = rawProvider({ kind: "anthropic", default_max_tokens: maxTokens });
      expect(configError(() => parse(raw)).message).toBe(
        "providers.p.default_max_tokens must be a non-negative integer",
      );
    }
  });

  test("rejects non-string api_key_env", () => {
    expect(configError(() => parse(rawProvider({ kind: "google", api_key_env: 1 }))).message).toBe(
      "providers.p.api_key_env must be a string",
    );
  });

  test("rejects non-boolean discover_models", () => {
    expect(
      configError(() => parse(rawProvider({ kind: "google", discover_models: "yes" }))).message,
    ).toBe("providers.p.discover_models must be a boolean");
  });
});

describe("parseConfig invalid model values", () => {
  test("rejects malformed models tables", () => {
    expect(configError(() => parse({ auth: AUTH, models: "x" })).message).toBe(
      "models must be a table/object",
    );
    expect(
      configError(() => parse({ auth: AUTH, models: { " ": { target: "p/m" } } })).message,
    ).toBe("Model alias must not be empty");
    expect(configError(() => parse({ auth: AUTH, models: { m: "x" } })).message).toBe(
      "models.m must be a table/object",
    );
  });

  test("requires a valid model target", () => {
    const withTarget = (target: unknown) => ({
      auth: AUTH,
      providers: { p: { kind: "google" } },
      models: { m: { target } },
    });
    expect(configError(() => parse(withTarget(undefined))).message).toBe(
      "models.m.target is required",
    );
    expect(configError(() => parse(withTarget(5))).message).toBe(
      "models.m.target must be a string",
    );
    expect(configError(() => parse(withTarget("  "))).message).toBe("models.m.target is required");
    expect(configError(() => parse(withTarget("noprovider"))).message).toBe(
      'models.m.target must be "provider/model"',
    );
    expect(configError(() => parse(withTarget("/model"))).message).toBe(
      'models.m.target must be "provider/model"',
    );
    expect(configError(() => parse(withTarget("p/"))).message).toBe(
      'models.m.target must be "provider/model"',
    );
    expect(configError(() => parse(withTarget("missing/model"))).message).toBe(
      'models.m.target references unknown provider "missing"',
    );
  });
});

describe("parseConfig invalid responses values", () => {
  test("rejects malformed responses tables and ttl", () => {
    expect(configError(() => parse({ auth: AUTH, responses: "x" })).message).toBe(
      "responses must be a table/object",
    );
    expect(configError(() => parse({ auth: AUTH, responses: { ttl_seconds: "60" } })).message).toBe(
      "responses.ttl_seconds must be a number",
    );
    for (const ttl of [0, -1, 1.5]) {
      expect(
        configError(() => parse({ auth: AUTH, responses: { ttl_seconds: ttl } })).message,
      ).toBe("responses.ttl_seconds must be a positive integer");
    }
  });

  test("rejects invalid max_entries", () => {
    expect(configError(() => parse({ auth: AUTH, responses: { max_entries: "5" } })).message).toBe(
      "responses.max_entries must be a number",
    );
    for (const maxEntries of [0, -1, 2.5]) {
      expect(
        configError(() => parse({ auth: AUTH, responses: { max_entries: maxEntries } })).message,
      ).toBe("responses.max_entries must be a positive integer");
    }
  });
});

describe("parseConfig invalid discovery values", () => {
  test("rejects malformed discovery tables and invalid values", () => {
    expect(configError(() => parse({ auth: AUTH, discovery: "x" })).message).toBe(
      "discovery must be a table/object",
    );
    expect(configError(() => parse({ auth: AUTH, discovery: { enabled: "yes" } })).message).toBe(
      "discovery.enabled must be a boolean",
    );
    expect(configError(() => parse({ auth: AUTH, discovery: { ttl_seconds: "5" } })).message).toBe(
      "discovery.ttl_seconds must be a number",
    );
    for (const ttl of [-1, 1.5]) {
      expect(
        configError(() => parse({ auth: AUTH, discovery: { ttl_seconds: ttl } })).message,
      ).toBe("discovery.ttl_seconds must be a non-negative integer");
    }
    expect(configError(() => parse({ auth: AUTH, discovery: { timeout_ms: "5" } })).message).toBe(
      "discovery.timeout_ms must be a number",
    );
    for (const timeout of [0, -5]) {
      expect(
        configError(() => parse({ auth: AUTH, discovery: { timeout_ms: timeout } })).message,
      ).toBe("discovery.timeout_ms must be a positive number");
    }
  });
});

describe("parseConfig request headers and rules", () => {
  test("parses forwarding settings and ordered header rules", () => {
    const result = parse({
      auth: AUTH,
      request_headers: { forward: false, exclude: ["x-internal"] },
      header_rules: [
        {
          models: ["alias-*"],
          upstream_models: ["up-*"],
          providers: ["p"],
          provider_kinds: ["auto"],
          upstream_kinds: ["anthropic"],
          request_headers: { "x-client-session": "ses_*" },
          header_exists: ["x-a"],
          header_absent: ["x-b"],
          set: { "x-mapped": "{header:x-client-session}" },
          remove: ["x-debug"],
        },
      ],
    });
    expect(result.warnings).toEqual([]);
    expect(result.config.requestHeaders).toEqual({ forward: false, exclude: ["x-internal"] });
    expect(result.config.headerRules).toEqual([
      {
        models: ["alias-*"],
        upstreamModels: ["up-*"],
        providers: ["p"],
        providerKinds: ["auto"],
        upstreamKinds: ["anthropic"],
        requestHeaders: { "x-client-session": "ses_*" },
        headerExists: ["x-a"],
        headerAbsent: ["x-b"],
        set: { "x-mapped": "{header:x-client-session}" },
        remove: ["x-debug"],
      },
    ]);
  });

  test("warns about unknown keys in request_headers and header_rules", () => {
    const result = parse({
      auth: AUTH,
      request_headers: { extra: 1 },
      header_rules: [{ extra: 1 }],
    });
    expect(result.warnings).toEqual([
      'Unsupported config key "request_headers.extra" ignored.',
      'Unsupported config key "header_rules[0].extra" ignored.',
    ]);
  });
});

describe("parseConfig invalid request headers and rules", () => {
  test("rejects invalid forwarding and rule values", () => {
    expect(configError(() => parse({ auth: AUTH, request_headers: "x" })).message).toBe(
      "request_headers must be a table/object",
    );
    expect(
      configError(() => parse({ auth: AUTH, request_headers: { forward: "yes" } })).message,
    ).toBe("request_headers.forward must be a boolean");
    expect(
      configError(() => parse({ auth: AUTH, request_headers: { exclude: "x" } })).message,
    ).toBe("request_headers.exclude must be an array of strings");
    expect(configError(() => parse({ auth: AUTH, header_rules: "x" })).message).toBe(
      "header_rules must be an array of tables ([[header_rules]])",
    );
    expect(configError(() => parse({ auth: AUTH, header_rules: ["x"] })).message).toBe(
      "header_rules[0] must be a table/object",
    );
    expect(configError(() => parse({ auth: AUTH, header_rules: [{ models: "x" }] })).message).toBe(
      "header_rules[0].models must be an array of strings",
    );
    expect(configError(() => parse({ auth: AUTH, header_rules: [{ set: "x" }] })).message).toBe(
      "header_rules[0].set must be a table of strings",
    );
    expect(
      configError(() => parse({ auth: AUTH, header_rules: [{ request_headers: { x: 1 } }] }))
        .message,
    ).toBe("header_rules[0].request_headers.x must be a string");
  });
});
