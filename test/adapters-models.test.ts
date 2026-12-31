import { describe, expect, test } from "bun:test";
import { anthropicAdapter } from "../src/adapters/anthropic";
import { googleAdapter } from "../src/adapters/google";
import { openAIChatAdapter } from "../src/adapters/openai-chat";
import { openAIResponsesAdapter } from "../src/adapters/openai-responses";
import type { UpstreamAdapter, UpstreamModelsPage, UpstreamRequest } from "../src/adapters/types";
import type { ResolvedTarget } from "../src/routing/types";
import { makeTarget } from "./helpers/adapters";

function modelsRequest(
  adapter: UpstreamAdapter,
  target: ResolvedTarget,
  pageToken?: string,
): UpstreamRequest {
  const build = adapter.buildModelsRequest;
  if (build === undefined) throw new Error(`${adapter.kind} does not build model list requests`);
  return build(target, pageToken);
}

function parseModels(adapter: UpstreamAdapter, json: unknown): UpstreamModelsPage {
  const parse = adapter.parseModelsResponse;
  if (parse === undefined) throw new Error(`${adapter.kind} does not parse model lists`);
  return parse(json);
}

describe("OpenAI-compatible model listing", () => {
  const target = makeTarget("openai-chat", "gpt-up", {
    baseUrl: "https://api.openai.com/v1/",
    apiKey: "sk-test",
    headers: { "x-org": "acme" },
  });

  test("both OpenAI adapters build GET /models with auth headers", () => {
    for (const adapter of [openAIChatAdapter, openAIResponsesAdapter]) {
      const built = modelsRequest(adapter, target);
      expect(built.method).toBe("GET");
      expect(built.url).toBe("https://api.openai.com/v1/models");
      expect(built.headers).toEqual({
        "x-org": "acme",
        Authorization: "Bearer sk-test",
        "content-type": "application/json",
        accept: "application/json",
      });
      expect(built.body).toBe("");
      expect(modelsRequest(adapter, target, "gpt-a").url).toBe(
        "https://api.openai.com/v1/models?after=gpt-a",
      );
    }
  });

  test("parses data[].id entries, trimming and skipping invalid ones", () => {
    for (const adapter of [openAIChatAdapter, openAIResponsesAdapter]) {
      expect(
        parseModels(adapter, {
          object: "list",
          data: [{ id: "gpt-a" }, { id: " gpt-b " }, { id: "" }, { id: 5 }, null, {}],
        }),
      ).toEqual({ models: ["gpt-a", "gpt-b"] });
    }
  });

  test("parses optional has_more/last_id pagination", () => {
    for (const adapter of [openAIChatAdapter, openAIResponsesAdapter]) {
      expect(
        parseModels(adapter, {
          data: [{ id: "gpt-a" }],
          has_more: true,
          last_id: "gpt-a",
        }),
      ).toEqual({ models: ["gpt-a"], nextPageToken: "gpt-a" });
      expect(
        parseModels(adapter, {
          data: [{ id: "gpt-b" }],
          has_more: false,
          last_id: "gpt-b",
        }),
      ).toEqual({ models: ["gpt-b"] });
      expect(parseModels(adapter, { data: [], has_more: true })).toEqual({ models: [] });
    }
  });

  test("returns an empty list for missing or malformed bodies", () => {
    for (const adapter of [openAIChatAdapter, openAIResponsesAdapter]) {
      expect(parseModels(adapter, { object: "list" })).toEqual({ models: [] });
      expect(parseModels(adapter, { data: "nope" })).toEqual({ models: [] });
      expect(parseModels(adapter, null)).toEqual({ models: [] });
      expect(parseModels(adapter, [])).toEqual({ models: [] });
    }
  });
});

describe("Anthropic model listing", () => {
  const target = makeTarget("anthropic", "claude-up", {
    baseUrl: "https://api.anthropic.com/v1/",
    apiKey: "sk-ant",
    headers: { "x-org": "acme" },
  });

  test("builds GET /models with version, key and page parameters", () => {
    const first = modelsRequest(anthropicAdapter, target);
    expect(first.method).toBe("GET");
    expect(first.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(first.headers).toEqual({
      "x-org": "acme",
      "x-api-key": "sk-ant",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(first.body).toBe("");
    const next = modelsRequest(anthropicAdapter, target, "claude-2");
    expect(next.url).toBe("https://api.anthropic.com/v1/models?limit=1000&after_id=claude-2");
  });

  test("parses model ids and has_more/last_id pagination", () => {
    expect(
      parseModels(anthropicAdapter, {
        data: [{ id: "claude-a" }, { id: " claude-b " }, { id: "" }, { id: 1 }],
        has_more: true,
        last_id: "claude-b",
      }),
    ).toEqual({ models: ["claude-a", "claude-b"], nextPageToken: "claude-b" });
    expect(
      parseModels(anthropicAdapter, {
        data: [{ id: "claude-c" }],
        has_more: false,
        last_id: "claude-c",
      }),
    ).toEqual({ models: ["claude-c"] });
  });

  test("ignores pagination when has_more is false or last_id is missing", () => {
    expect(parseModels(anthropicAdapter, { data: [], has_more: true })).toEqual({ models: [] });
    expect(parseModels(anthropicAdapter, { data: [], has_more: "yes", last_id: "x" })).toEqual({
      models: [],
    });
    expect(parseModels(anthropicAdapter, "nope")).toEqual({ models: [] });
  });
});

describe("Google model listing", () => {
  const target = makeTarget("google", "gemini-up", {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/",
    apiKey: "goog-key",
    headers: { "x-org": "acme" },
  });

  test("builds GET /models with page size, page token and key header", () => {
    const first = modelsRequest(googleAdapter, target);
    expect(first.method).toBe("GET");
    expect(first.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    expect(first.headers).toEqual({
      "x-org": "acme",
      "x-goog-api-key": "goog-key",
      "content-type": "application/json",
      accept: "application/json",
    });
    expect(first.body).toBe("");
    const next = modelsRequest(googleAdapter, target, "token-2");
    expect(next.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=token-2",
    );
  });

  test("strips the models/ prefix and parses nextPageToken", () => {
    expect(
      parseModels(googleAdapter, {
        models: [
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-embed", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemini-tts", supportedGenerationMethods: ["countTokens"] },
          { name: "models/models/gemini-nested" },
          { name: "gemini-plain" },
          { name: "models/" },
          { name: 5 },
          null,
        ],
        nextPageToken: "next-token",
      }),
    ).toEqual({
      models: ["gemini-2.5-flash", "gemini-embed", "gemini-nested", "gemini-plain"],
      nextPageToken: "next-token",
    });
  });

  test("omits pagination when nextPageToken is absent or empty", () => {
    expect(parseModels(googleAdapter, { models: [] })).toEqual({ models: [] });
    expect(parseModels(googleAdapter, { models: [], nextPageToken: "" })).toEqual({ models: [] });
    expect(parseModels(googleAdapter, undefined)).toEqual({ models: [] });
  });
});
