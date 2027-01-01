import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveConfigPath } from "../src/config/load";
import { ConfigError, type ProviderConfig } from "../src/config/schema";

const NO_ENV: Readonly<Record<string, string | undefined>> = {};

let tempDir = "";

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "modelmadoguchi-config-"));
});

afterAll(async () => {
  if (tempDir.length > 0) await rm(tempDir, { recursive: true, force: true });
});

async function writeConfigFile(name: string, content: string): Promise<string> {
  const path = join(tempDir, name);
  await writeFile(path, content, "utf8");
  return path;
}

async function loadError(
  path: string,
  env: Readonly<Record<string, string | undefined>> = NO_ENV,
): Promise<ConfigError> {
  try {
    await loadConfig({ path, env });
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("Expected a ConfigError to be thrown");
}

function requireProvider(providers: Record<string, ProviderConfig>, name: string): ProviderConfig {
  const found = providers[name];
  if (found === undefined) throw new Error(`test setup: provider ${name} missing`);
  return found;
}

describe("resolveConfigPath", () => {
  test("defaults to modelmadoguchi.toml", () => {
    expect(resolveConfigPath(NO_ENV)).toBe("modelmadoguchi.toml");
  });

  test("honours MODELMADOGUCHI_CONFIG", () => {
    expect(resolveConfigPath({ MODELMADOGUCHI_CONFIG: "/etc/mm.toml" })).toBe("/etc/mm.toml");
  });
});

describe("loadConfig valid files", () => {
  test("loads and validates a TOML file", async () => {
    const path = await writeConfigFile(
      "valid.toml",
      [
        "[server]",
        'host = "0.0.0.0"',
        "port = 9000",
        "",
        "[auth]",
        'api_keys = ["key-1"]',
        "",
        "[providers.main]",
        'kind = "openai-chat"',
        'base_url = "http://localhost:1234/v1"',
        'api_key_env = "MAIN_KEY"',
        "",
        "[providers.main.headers]",
        'x-org = "acme"',
        "",
        '[models."fast"]',
        'target = "main/gpt-fast"',
        "",
        "[responses]",
        "ttl_seconds = 120",
        "max_entries = 50",
        "",
      ].join("\n"),
    );
    const result = await loadConfig({ path, env: { MAIN_KEY: "secret" } });
    expect(result.warnings).toEqual([]);
    expect(result.config.server).toEqual({ host: "0.0.0.0", port: 9000 });
    expect(result.config.auth.apiKeys).toEqual(["key-1"]);
    const main = requireProvider(result.config.providers, "main");
    expect(main.kind).toBe("openai-chat");
    expect(main.baseUrl).toBe("http://localhost:1234/v1");
    expect(main.apiKeyEnv).toBe("MAIN_KEY");
    expect(main.headers).toEqual({ "x-org": "acme" });
    expect(result.config.models.fast).toEqual({ alias: "fast", target: "main/gpt-fast" });
    expect(result.config.responses).toEqual({ ttlSeconds: 120, maxEntries: 50 });
  });
});

describe("loadConfig env and warnings", () => {
  test("passes environment overrides through to the parser", async () => {
    const path = await writeConfigFile(
      "env.toml",
      ["[auth]", 'api_keys = ["from-file"]', ""].join("\n"),
    );
    const result = await loadConfig({ path, env: { MODELMADOGUCHI_API_KEYS: "from-env" } });
    expect(result.config.auth.apiKeys).toEqual(["from-env"]);
  });

  test("reports unknown TOML keys as warnings without failing", async () => {
    const path = await writeConfigFile(
      "warnings.toml",
      [
        "[auth]",
        'api_keys = ["k"]',
        "",
        "[mystery]",
        "enabled = true",
        "",
        "[providers.p]",
        'kind = "google"',
        "unknown_option = 1",
        "",
      ].join("\n"),
    );
    const result = await loadConfig({ path, env: NO_ENV });
    expect(result.warnings).toEqual([
      'Unsupported config key "mystery" ignored.',
      'Unsupported config key "providers.p.unknown_option" ignored.',
    ]);
  });
});

describe("loadConfig request headers", () => {
  test("loads forwarding settings and header rules from TOML", async () => {
    const path = await writeConfigFile(
      "headers.toml",
      [
        "[auth]",
        'api_keys = ["key-1"]',
        "",
        "[request_headers]",
        "forward = false",
        'exclude = ["x-internal"]',
        "",
        "[[header_rules]]",
        'providers = ["p"]',
        'request_headers = { "x-client-session" = "ses_*" }',
        'set = { "x-opencode-session" = "{header:x-client-session}" }',
        'remove = ["x-debug"]',
        "",
        "[providers.p]",
        'kind = "openai-chat"',
        'base_url = "http://localhost:1234/v1"',
        "",
      ].join("\n"),
    );
    const result = await loadConfig({ path, env: NO_ENV });
    expect(result.warnings).toEqual([]);
    expect(result.config.requestHeaders).toEqual({ forward: false, exclude: ["x-internal"] });
    expect(result.config.headerRules).toEqual([
      {
        providers: ["p"],
        requestHeaders: { "x-client-session": "ses_*" },
        set: { "x-opencode-session": "{header:x-client-session}" },
        remove: ["x-debug"],
      },
    ]);
  });
});

describe("loadConfig errors", () => {
  test("wraps missing files in a ConfigError", async () => {
    const path = join(tempDir, "does-not-exist.toml");
    const error = await loadError(path);
    expect(error.message).toContain("Failed to read config file");
    expect(error.message).toContain(path);
  });

  test("wraps invalid TOML in a ConfigError", async () => {
    const path = await writeConfigFile("broken.toml", "[auth\napi_keys = [");
    const error = await loadError(path);
    expect(error.message).toContain("Invalid TOML");
    expect(error.message).toContain(path);
  });

  test("rejects unsupported config file types", async () => {
    const tsPath = await writeConfigFile("config.ts", "export default {};\n");
    expect((await loadError(tsPath)).message).toContain("not supported yet");
    const yamlPath = await writeConfigFile("config.yaml", "auth: {}\n");
    expect((await loadError(yamlPath)).message).toContain("Unsupported config file type");
  });

  test("propagates ConfigError from validation", async () => {
    const path = await writeConfigFile("invalid.toml", ["[auth]", "api_keys = []", ""].join("\n"));
    const error = await loadError(path);
    expect(error.message).toContain("No downstream API keys configured");
  });
});
