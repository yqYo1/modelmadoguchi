import { describe, expect, test } from "bun:test";
import type { Config, ProviderConfig } from "../src/config/schema";
import { loadConfig } from "../src/config/load";

function providerOf(config: Config, name: string): ProviderConfig {
  const found = config.providers[name];
  if (found === undefined) throw new Error(`test setup: provider ${name} missing`);
  return found;
}

function sectionOf(text: string, name: string): string {
  const marker = `[${name}]`;
  const start = text.indexOf(marker);
  if (start < 0) throw new Error(`example config is missing a ${marker} section`);
  const next = text.indexOf("\n[", start + marker.length);
  return next < 0 ? text.slice(start) : text.slice(start, next);
}

describe("modelmadoguchi.example.toml", () => {
  test("is valid and produces no config warnings", async () => {
    const result = await loadConfig({
      path: "modelmadoguchi.example.toml",
      env: {
        OPENAI_API_KEY: "openai-test",
        ANTHROPIC_API_KEY: "anthropic-test",
        GEMINI_API_KEY: "gemini-test",
        OPENCODE_API_KEY: "opencode-test",
      },
    });
    expect(result.warnings).toEqual([]);
    expect(result.config.auth.apiKeys).toEqual(["change-me-downstream-key"]);
    expect(Object.keys(result.config.providers).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "anthropic",
      "google",
      "local",
      "openai",
      "openai-responses",
      "opencode-go",
    ]);
    expect(result.config.models).toMatchObject({
      fast: { target: "openai/gpt-4o-mini" },
      claude: { target: "anthropic/claude-sonnet-4-5" },
    });
    expect(result.config.discovery).toEqual({ enabled: true, ttlSeconds: 0, timeoutMs: 10_000 });
    expect(result.config.usage).toEqual({ ttlSeconds: 0, timeoutMs: 10_000 });
    expect(providerOf(result.config, "opencode-go").usageApi).toBe("auto");
  });

  test("documents the usage section and the opencode-go usage_api option", async () => {
    const text = await Bun.file("modelmadoguchi.example.toml").text();
    const usage = sectionOf(text, "usage");
    expect(usage).toMatch(/^ttl_seconds = 0\b/m);
    expect(usage).toMatch(/^timeout_ms = 10000\b/m);
    const opencodeGo = sectionOf(text, "providers.opencode-go");
    expect(opencodeGo).toMatch(/^kind = "auto"/m);
    expect(opencodeGo).toMatch(/usage_api\s*=\s*"auto"/);
  });
});
