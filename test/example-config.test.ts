import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config/load";

describe("modelmadoguchi.example.toml", () => {
  test("is valid and produces no config warnings", async () => {
    const result = await loadConfig({
      path: "modelmadoguchi.example.toml",
      env: {
        OPENAI_API_KEY: "openai-test",
        ANTHROPIC_API_KEY: "anthropic-test",
        GEMINI_API_KEY: "gemini-test",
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
    ]);
    expect(result.config.models).toMatchObject({
      fast: { target: "openai/gpt-4o-mini" },
      claude: { target: "anthropic/claude-sonnet-4-5" },
    });
    expect(result.config.discovery).toEqual({ enabled: true, ttlSeconds: 0, timeoutMs: 10_000 });
  });
});
