import { describe, expect, test } from "bun:test";
import { type Config, parseConfig, type ProviderConfig } from "../src/config/schema";
import {
  buildUpstreamRequestHeaders,
  collectForwardedHeaders,
  type HeaderRuleContext,
  headerRuleMatches,
  interpolateHeaderValue,
  isReservedForwardHeader,
  matchesPattern,
  RESERVED_FORWARD_HEADERS,
} from "../src/routing/headers";
import { mergeHeaders } from "../src/util/headers";

function buildConfig(
  overrides: Record<string, unknown> = {},
  providerOverrides: Record<string, unknown> = {},
): Config {
  return parseConfig(
    {
      auth: { api_keys: ["downstream-key"] },
      providers: {
        p: {
          kind: "openai-chat",
          api_key_env: "UPSTREAM_KEY",
          headers: { "User-Agent": "provider-ua", "x-static": "static" },
          ...providerOverrides,
        },
      },
      ...overrides,
    },
    { env: { UPSTREAM_KEY: "sk-upstream" } },
  ).config;
}

function providerOf(config: Config, name = "p"): ProviderConfig {
  const provider = config.providers[name];
  if (provider === undefined) throw new Error(`test setup: provider ${name} missing`);
  return provider;
}

function context(overrides: Partial<HeaderRuleContext> = {}): HeaderRuleContext {
  return {
    requestedModel: "p/up-model",
    upstreamModel: "up-model",
    providerName: "p",
    providerKind: "openai-chat",
    upstreamKind: "openai-chat",
    requestHeaders: new Headers(),
    ...overrides,
  };
}

function headersFrom(entries: Record<string, string>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(entries)) headers.set(name, value);
  return headers;
}

function build(config: Config, requestHeaders: Headers): Record<string, string> {
  const ruleContext = context({ requestHeaders });
  return buildUpstreamRequestHeaders({
    config,
    provider: providerOf(config),
    requestedModel: ruleContext.requestedModel,
    upstreamModel: ruleContext.upstreamModel,
    upstreamKind: ruleContext.upstreamKind,
    requestHeaders: ruleContext.requestHeaders,
  });
}

const ruleRequestHeaders = headersFrom({
  "x-client-session": "ses_abc",
  "x-opencode-session": "ses_old",
  "x-debug": "1",
});

describe("request header forwarding", () => {
  test("forwards safe downstream headers and skips reserved and excluded names", () => {
    const requestHeaders = headersFrom({
      authorization: "Bearer downstream",
      cookie: "session=secret",
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json",
      "x-api-key": "downstream-key",
      "x-opencode-session": "ses_123",
      "x-client-session": "client-session",
      "user-agent": "client-ua",
      "x-forwarded-for": "203.0.113.1",
      "x-internal": "internal",
    });
    const config = buildConfig({
      request_headers: { forward: true, exclude: ["X-Forwarded-For", "x-internal"] },
    });
    expect(build(config, requestHeaders)).toEqual({
      "x-opencode-session": "ses_123",
      "x-client-session": "client-session",
      "User-Agent": "provider-ua",
      "x-static": "static",
    });
  });

  test("does not forward when forward is false, but rules still run", () => {
    const config = buildConfig({
      request_headers: { forward: false },
      header_rules: [
        {
          providers: ["p"],
          request_headers: { "x-client-session": "ses_*" },
          set: { "x-mapped": "{header:x-client-session}" },
        },
      ],
    });
    const requestHeaders = headersFrom({
      "x-client-session": "ses_abc",
      "x-opencode-session": "ses_123",
    });
    expect(build(config, requestHeaders)).toEqual({
      "User-Agent": "provider-ua",
      "x-static": "static",
      "x-mapped": "ses_abc",
    });
  });

  test("reserved headers cannot be forwarded automatically", () => {
    for (const name of ["Authorization", "Cookie", "X-API-Key", "x-goog-api-key", "Host"]) {
      expect(isReservedForwardHeader(name)).toBe(true);
    }
    expect(isReservedForwardHeader("x-opencode-session")).toBe(false);
    expect(RESERVED_FORWARD_HEADERS.has("content-type")).toBe(true);
    const headers = headersFrom({ "x-opencode-session": "ses_1" });
    expect(collectForwardedHeaders(headers, { forward: true, exclude: [] })).toEqual({
      "x-opencode-session": "ses_1",
    });
    expect(collectForwardedHeaders(headers, { forward: false, exclude: [] })).toEqual({});
  });
});

describe("header merging and matching", () => {
  test("merges headers case-insensitively with later values winning", () => {
    expect(
      mergeHeaders(
        { "user-agent": "client", "x-a": "1" },
        { "User-Agent": "provider", "x-b": "2" },
      ),
    ).toEqual({ "x-a": "1", "User-Agent": "provider", "x-b": "2" });
  });

  test("matches exact values and * wildcard patterns", () => {
    expect(matchesPattern("exact", "exact")).toBe(true);
    expect(matchesPattern("exact", "other")).toBe(false);
    expect(matchesPattern("ses_*", "ses_abc")).toBe(true);
    expect(matchesPattern("ses_*", "other_abc")).toBe(false);
    expect(matchesPattern("*", "anything")).toBe(true);
    expect(matchesPattern("a*b*c", "axxbyyc")).toBe(true);
    expect(matchesPattern("a*b*c", "axxbyy")).toBe(false);
    expect(matchesPattern("a?c", "abc")).toBe(false);
    expect(matchesPattern("a.b", "axb")).toBe(false);
  });

  test("interpolates {header:NAME} placeholders and uses empty for missing headers", () => {
    const headers = headersFrom({ "x-client-session": "ses_abc" });
    expect(interpolateHeaderValue("v-{header:x-client-session}", headers)).toBe("v-ses_abc");
    expect(interpolateHeaderValue("{header:missing}", headers)).toBe("");
    expect(interpolateHeaderValue("literal", headers)).toBe("literal");
  });
});

describe("conditional header rules", () => {
  test("matches all specified conditions and supports globs", () => {
    const rule = {
      models: ["alias-*", "p/up-model"],
      upstreamModels: ["up-*"],
      providers: ["p*"],
      providerKinds: ["openai-*"],
      upstreamKinds: ["openai-*"],
      requestHeaders: { "x-client-session": "ses_*" },
      headerExists: ["x-debug"],
      headerAbsent: ["x-blocked"],
    };
    expect(headerRuleMatches(rule, context({ requestHeaders: ruleRequestHeaders }))).toBe(true);
    expect(
      headerRuleMatches(
        rule,
        context({ requestHeaders: ruleRequestHeaders, requestedModel: "p/other" }),
      ),
    ).toBe(false);
    expect(
      headerRuleMatches(
        rule,
        context({ requestHeaders: ruleRequestHeaders, upstreamModel: "other" }),
      ),
    ).toBe(false);
    expect(
      headerRuleMatches(rule, context({ requestHeaders: ruleRequestHeaders, providerName: "q" })),
    ).toBe(false);
    expect(
      headerRuleMatches(
        rule,
        context({ requestHeaders: ruleRequestHeaders, providerKind: "anthropic" }),
      ),
    ).toBe(false);
    expect(
      headerRuleMatches(
        rule,
        context({ requestHeaders: ruleRequestHeaders, upstreamKind: "google" }),
      ),
    ).toBe(false);
    expect(
      headerRuleMatches(rule, context({ requestHeaders: headersFrom({ "x-debug": "1" }) })),
    ).toBe(false);
    expect(
      headerRuleMatches(rule, context({ requestHeaders: headersFrom({ "x-blocked": "1" }) })),
    ).toBe(false);
  });

  test("empty condition lists and absent conditions impose no constraint", () => {
    expect(headerRuleMatches({}, context({ requestHeaders: ruleRequestHeaders }))).toBe(true);
    expect(
      headerRuleMatches(
        { models: [], providers: [] },
        context({ requestHeaders: ruleRequestHeaders }),
      ),
    ).toBe(true);
    expect(
      headerRuleMatches({ headerExists: [] }, context({ requestHeaders: ruleRequestHeaders })),
    ).toBe(true);
    expect(
      headerRuleMatches({ headerAbsent: [] }, context({ requestHeaders: ruleRequestHeaders })),
    ).toBe(true);
  });
});

describe("conditional header rule actions", () => {
  test("applies rules in order, removes first, sets and interpolates afterwards", () => {
    const config = buildConfig({
      header_rules: [
        {
          providers: ["p"],
          set: { "x-order": "1", "x-remove": "first", "x-map": "{header:x-client-session}" },
          remove: ["x-debug", "X-STATIC"],
        },
        {
          providers: ["p"],
          set: { "x-order": "2" },
          remove: ["x-remove"],
        },
      ],
    });
    const result = build(config, ruleRequestHeaders);
    expect(result).toEqual({
      "x-client-session": "ses_abc",
      "x-opencode-session": "ses_old",
      "User-Agent": "provider-ua",
      "x-order": "2",
      "x-map": "ses_abc",
    });
  });

  test("conditions use the original downstream headers, not headers modified by rules", () => {
    const config = buildConfig({
      header_rules: [
        { providers: ["p"], set: { "x-added": "1" }, remove: ["x-client-session"] },
        { providers: ["p"], header_exists: ["x-added"], set: { "x-second": "1" } },
        {
          providers: ["p"],
          request_headers: { "x-client-session": "ses_*" },
          set: { "x-third": "1" },
        },
      ],
    });
    const result = build(config, ruleRequestHeaders);
    expect(result["x-added"]).toBe("1");
    expect(result["x-second"]).toBeUndefined();
    expect(result["x-third"]).toBe("1");
    expect(result["x-client-session"]).toBeUndefined();
  });

  test("remove runs before set within a rule", () => {
    const config = buildConfig({
      header_rules: [{ providers: ["p"], remove: ["x-same"], set: { "x-same": "set" } }],
    });
    expect(build(config, headersFrom({ "x-same": "client" }))["x-same"]).toBe("set");
  });
});

describe("excluded headers in rules", () => {
  test("exclude only suppresses forwarding; rules can still match and copy excluded headers", () => {
    const config = buildConfig({
      request_headers: { exclude: ["x-internal"] },
      header_rules: [
        {
          request_headers: { "x-internal": "secret" },
          set: { "x-copied": "{header:x-internal}" },
        },
      ],
    });
    const result = build(config, headersFrom({ "x-internal": "secret" }));
    expect(result["x-internal"]).toBeUndefined();
    expect(result["x-copied"]).toBe("secret");
  });
});

describe("auto provider header rule conditions", () => {
  test("auto providers can match configured kind and effective upstream kind", () => {
    const config = buildConfig(
      {
        header_rules: [
          {
            provider_kinds: ["auto"],
            upstream_kinds: ["anthropic"],
            set: { "x-native": "anthropic" },
          },
        ],
      },
      { kind: "auto" },
    );
    const options = {
      config,
      provider: providerOf(config),
      requestedModel: "p/up-model",
      upstreamModel: "up-model",
      requestHeaders: ruleRequestHeaders,
    };
    expect(buildUpstreamRequestHeaders({ ...options, upstreamKind: "anthropic" })["x-native"]).toBe(
      "anthropic",
    );
    expect(
      buildUpstreamRequestHeaders({
        ...options,
        upstreamKind: "openai-chat",
      })["x-native"],
    ).toBeUndefined();
  });
});
