import { afterEach, describe, expect, test } from "bun:test";
import type { ProviderConfig, UsageSourceId } from "../src/config/schema";
import { formatUsageResponse, parseUsageRange } from "../src/downstream/usage";
import { GatewayError } from "../src/errors";
import { createResolvedTarget } from "../src/routing/resolve";
import {
  deepSeekBalanceUrl,
  moonshotBalanceUrl,
  parseDeepSeekBalance,
  parseMoonshotBalance,
} from "../src/usage/balances";
import { parseCsvRows, parseCsvTable } from "../src/usage/csv";
import { openCodeConsoleUsageUrl, parseOpenCodeConsoleUsage } from "../src/usage/opencode-console";
import { openCodeGoUsageUrl, parseOpenCodeGoUsage } from "../src/usage/opencode-go";
import {
  fetchOpenRouterUsage,
  openRouterUrls,
  parseOpenRouterCredits,
  parseOpenRouterKey,
} from "../src/usage/openrouter";
import { detectUsageSource } from "../src/usage/sources";
import type {
  ProviderUsage,
  ProviderUsageError,
  ProviderUsageOk,
  UsageCredits,
  UsageFetchContext,
  UsageSpend,
} from "../src/usage/types";
import {
  clampPercent,
  compareStrings,
  finiteNumber,
  isHost,
  isOpenCodeHost,
  normalizeReset,
  parseUrl,
  stripPathSuffixes,
} from "../src/usage/util";
import { jsonResponse, type MockServer, startMockServer } from "./helpers/mock-upstream";

const FIXED_ISO = "2023-11-14T22:13:20.000Z";

const servers: MockServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function provider(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: "p",
    kind: "openai-chat",
    baseUrl: "https://example.test/v1",
    headers: {},
    timeoutMs: 120_000,
    discoverModels: true,
    usageApi: "auto",
    maxTokensField: "max_completion_tokens",
    anthropicVersion: "2023-06-01",
    sendSamplingParams: true,
    defaultMaxTokens: 8192,
    ...overrides,
  };
}

function gatewayError(fn: () => unknown): GatewayError {
  try {
    fn();
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error("Expected a GatewayError to be thrown");
}

async function rejection(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error("Expected a GatewayError to be rejected");
}

function fetchContext(baseUrl: string): UsageFetchContext {
  const openRouterProvider = provider({
    name: "openrouter",
    baseUrl,
    usageApi: "openrouter",
  });
  const target = createResolvedTarget(
    { providerName: openRouterProvider.name, provider: openRouterProvider, model: "" },
    {},
  );
  return {
    provider: openRouterProvider,
    target,
    range: "30d",
    timeoutMs: 5000,
  };
}

interface AutoCase {
  name: string;
  baseUrl: string;
  expected: UsageSourceId | undefined;
}

const AUTO_SOURCE_CASES: readonly AutoCase[] = [
  {
    name: "opencode.ai /inference/go -> opencode-go",
    baseUrl: "https://opencode.ai/inference/go",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /inference/go/openai/v1 -> opencode-go",
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /inference/go/anthropic/v1 -> opencode-go",
    baseUrl: "https://opencode.ai/inference/go/anthropic/v1",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /inference/go/google/v1beta -> opencode-go",
    baseUrl: "https://opencode.ai/inference/go/google/v1beta",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /zen/go -> opencode-go",
    baseUrl: "https://opencode.ai/zen/go",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /zen/go/openai/v1 -> opencode-go",
    baseUrl: "https://opencode.ai/zen/go/openai/v1",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai subdomain /inference/go -> opencode-go",
    baseUrl: "https://go.opencode.ai/inference/go",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /inference/go/ trailing slash -> opencode-go",
    baseUrl: "https://opencode.ai/inference/go/",
    expected: "opencode-go",
  },
  {
    name: "opencode.ai /console/api -> opencode-console",
    baseUrl: "https://opencode.ai/console/api",
    expected: "opencode-console",
  },
  {
    name: "opencode.ai /console/api/v2 -> opencode-console",
    baseUrl: "https://opencode.ai/console/api/v2",
    expected: "opencode-console",
  },
  {
    name: "opencode.ai /inference/v1 PAYG -> none",
    baseUrl: "https://opencode.ai/inference/v1",
    expected: undefined,
  },
  {
    name: "opencode.ai /console -> none",
    baseUrl: "https://opencode.ai/console",
    expected: undefined,
  },
  { name: "opencode.ai root -> none", baseUrl: "https://opencode.ai", expected: undefined },
  {
    name: "openrouter.ai /api/v1 -> openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    expected: "openrouter",
  },
  {
    name: "openrouter.ai subdomain -> openrouter",
    baseUrl: "https://api.openrouter.ai",
    expected: "openrouter",
  },
  {
    name: "api.deepseek.com -> deepseek",
    baseUrl: "https://api.deepseek.com",
    expected: "deepseek",
  },
  {
    name: "api.deepseek.com /v1 -> deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    expected: "deepseek",
  },
  {
    name: "api.moonshot.ai /v1 -> moonshot",
    baseUrl: "https://api.moonshot.ai/v1",
    expected: "moonshot",
  },
  {
    name: "api.moonshot.cn /v1 -> moonshot",
    baseUrl: "https://api.moonshot.cn/v1",
    expected: "moonshot",
  },
  { name: "api.openai.com -> none", baseUrl: "https://api.openai.com/v1", expected: undefined },
  {
    name: "loopback openai-chat -> none",
    baseUrl: "http://127.0.0.1:4010/v1",
    expected: undefined,
  },
  {
    name: "lookalike opencode.ai.evil.test -> none",
    baseUrl: "https://opencode.ai.evil.test/inference/go",
    expected: undefined,
  },
  {
    name: "lookalike notopencode.ai -> none",
    baseUrl: "https://notopencode.ai/inference/go",
    expected: undefined,
  },
  {
    name: "lookalike deepseek.com.evil.test -> none",
    baseUrl: "https://deepseek.com.evil.test",
    expected: undefined,
  },
  {
    name: "uppercase OPENCODE.AI /inference/go -> opencode-go",
    baseUrl: "https://OPENCODE.AI/inference/go",
    expected: "opencode-go",
  },
];

describe("detectUsageSource auto detection", () => {
  for (const entry of AUTO_SOURCE_CASES) {
    test(entry.name, () => {
      expect(detectUsageSource(provider({ baseUrl: entry.baseUrl }))).toBe(entry.expected);
    });
  }

  test("auto tolerates an unparsable URL", () => {
    expect(detectUsageSource(provider({ baseUrl: "not a url" }))).toBeUndefined();
  });
});

describe("detectUsageSource explicit overrides", () => {
  test("forces the configured source regardless of host", () => {
    const base = "https://example.test/v1";
    expect(detectUsageSource(provider({ baseUrl: base, usageApi: "opencode-go" }))).toBe(
      "opencode-go",
    );
    expect(detectUsageSource(provider({ baseUrl: base, usageApi: "opencode-console" }))).toBe(
      "opencode-console",
    );
    expect(
      detectUsageSource(
        provider({ baseUrl: "https://opencode.ai/inference/go", usageApi: "openrouter" }),
      ),
    ).toBe("openrouter");
    expect(
      detectUsageSource(
        provider({ baseUrl: "https://openrouter.ai/api/v1", usageApi: "deepseek" }),
      ),
    ).toBe("deepseek");
    expect(
      detectUsageSource(provider({ baseUrl: "https://api.deepseek.com", usageApi: "moonshot" })),
    ).toBe("moonshot");
  });

  test("none always opts out", () => {
    expect(
      detectUsageSource(
        provider({ baseUrl: "https://opencode.ai/inference/go", usageApi: "none" }),
      ),
    ).toBeUndefined();
    expect(
      detectUsageSource(provider({ baseUrl: "https://openrouter.ai/api/v1", usageApi: "none" })),
    ).toBeUndefined();
  });

  test("explicit sources do not require a parseable URL", () => {
    expect(detectUsageSource(provider({ baseUrl: "not a url", usageApi: "opencode-go" }))).toBe(
      "opencode-go",
    );
    expect(detectUsageSource(provider({ baseUrl: "not a url", usageApi: "auto" }))).toBeUndefined();
  });

  test("defaults to auto when usageApi is absent", () => {
    expect(
      detectUsageSource(
        provider({ usageApi: undefined, baseUrl: "https://opencode.ai/console/api" }),
      ),
    ).toBe("opencode-console");
    expect(
      detectUsageSource(provider({ usageApi: undefined, baseUrl: "https://example.test/v1" })),
    ).toBeUndefined();
  });
});

describe("detectUsageSource auto-kind path fallback", () => {
  test("detects opencode-go for /go paths on an auto provider", () => {
    const base = "http://127.0.0.1:4010";
    expect(detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/go` }))).toBe(
      "opencode-go",
    );
    expect(detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/go/v1` }))).toBe(
      "opencode-go",
    );
    expect(detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/go/` }))).toBe(
      "opencode-go",
    );
    expect(
      detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/inference/go` })),
    ).toBeUndefined();
  });

  test("detects opencode-console for /console/api paths on an auto provider", () => {
    const base = "http://127.0.0.1:4010";
    expect(detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/console/api` }))).toBe(
      "opencode-console",
    );
    expect(detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/console/api/v2` }))).toBe(
      "opencode-console",
    );
    expect(
      detectUsageSource(provider({ kind: "auto", baseUrl: `${base}/console` })),
    ).toBeUndefined();
  });

  test("does not use the path fallback for non-auto kinds", () => {
    const base = "http://127.0.0.1:4010";
    expect(detectUsageSource(provider({ baseUrl: `${base}/go` }))).toBeUndefined();
    expect(detectUsageSource(provider({ baseUrl: `${base}/console/api` }))).toBeUndefined();
  });
});

describe("usage endpoint URL builders", () => {
  test("openCodeGoUsageUrl strips gateway suffixes and appends /v1/usage", () => {
    expect(openCodeGoUsageUrl("https://opencode.ai/inference/go")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://opencode.ai/inference/go/openai/v1")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://opencode.ai/inference/go/anthropic/v1")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://opencode.ai/inference/go/google/v1beta")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://opencode.ai/zen/go/openai/v1")).toBe(
      "https://opencode.ai/zen/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://example.test/go/v1/openai/v1")).toBe(
      "https://example.test/go/v1/usage",
    );
    expect(gatewayError(() => openCodeGoUsageUrl("not a url")).code).toBe(
      "upstream_invalid_response",
    );
  });

  test("openCodeConsoleUsageUrl builds the export URL with a range query", () => {
    expect(openCodeConsoleUsageUrl("https://opencode.ai/console/api", "30d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=30d",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/console", "7d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=7d",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/console/api/", "90d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=90d",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/console/api/v1", "7d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=7d",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/console/v2", "30d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=30d",
    );
    expect(gatewayError(() => openCodeConsoleUsageUrl("not a url", "30d")).code).toBe(
      "upstream_invalid_response",
    );
  });
});

describe("OpenCode cross-source URL derivation", () => {
  test("opencode.ai cross-source URLs derive the canonical usage host path", () => {
    expect(openCodeGoUsageUrl("https://opencode.ai/console/api")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://opencode.ai/console")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("https://opencode.ai/console/api/v1")).toBe(
      "https://opencode.ai/inference/go/v1/usage",
    );
    expect(openCodeGoUsageUrl("http://127.0.0.1:4010/console/api")).toBe(
      "http://127.0.0.1:4010/console/api/v1/usage",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/inference/go", "7d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=7d",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/inference/v1", "30d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=30d",
    );
    expect(openCodeConsoleUsageUrl("https://opencode.ai/zen/go", "90d")).toBe(
      "https://opencode.ai/console/api/v2/usage/export?range=90d",
    );
    expect(openCodeConsoleUsageUrl("http://127.0.0.1:4010/inference/go", "7d")).toBe(
      "http://127.0.0.1:4010/inference/go/v2/usage/export?range=7d",
    );
  });
});

describe("OpenRouter and balance endpoint URL builders", () => {
  test("openRouterUrls ensures an /api/v1 base", () => {
    expect(openRouterUrls("https://openrouter.ai/api/v1")).toEqual({
      key: "https://openrouter.ai/api/v1/key",
      credits: "https://openrouter.ai/api/v1/credits",
    });
    expect(openRouterUrls("https://openrouter.ai/api")).toEqual({
      key: "https://openrouter.ai/api/v1/key",
      credits: "https://openrouter.ai/api/v1/credits",
    });
    expect(openRouterUrls("https://openrouter.ai")).toEqual({
      key: "https://openrouter.ai/api/v1/key",
      credits: "https://openrouter.ai/api/v1/credits",
    });
    expect(openRouterUrls("https://openrouter.ai/v1")).toEqual({
      key: "https://openrouter.ai/v1/key",
      credits: "https://openrouter.ai/v1/credits",
    });
    expect(openRouterUrls("https://openrouter.ai/proxy")).toEqual({
      key: "https://openrouter.ai/proxy/v1/key",
      credits: "https://openrouter.ai/proxy/v1/credits",
    });
    expect(gatewayError(() => openRouterUrls("not a url")).code).toBe("upstream_invalid_response");
  });

  test("deepSeekBalanceUrl strips /v1, /beta and /anthropic suffixes", () => {
    expect(deepSeekBalanceUrl("https://api.deepseek.com")).toBe(
      "https://api.deepseek.com/user/balance",
    );
    expect(deepSeekBalanceUrl("https://api.deepseek.com/v1")).toBe(
      "https://api.deepseek.com/user/balance",
    );
    expect(deepSeekBalanceUrl("https://api.deepseek.com/beta")).toBe(
      "https://api.deepseek.com/user/balance",
    );
    expect(deepSeekBalanceUrl("https://api.deepseek.com/anthropic")).toBe(
      "https://api.deepseek.com/user/balance",
    );
    expect(deepSeekBalanceUrl("https://api.deepseek.com/v1/anthropic")).toBe(
      "https://api.deepseek.com/user/balance",
    );
    expect(deepSeekBalanceUrl("https://example.test/proxy/v1")).toBe(
      "https://example.test/proxy/user/balance",
    );
    expect(gatewayError(() => deepSeekBalanceUrl("not a url")).code).toBe(
      "upstream_invalid_response",
    );
  });

  test("moonshotBalanceUrl strips /v1 and /anthropic suffixes", () => {
    expect(moonshotBalanceUrl("https://api.moonshot.ai")).toBe(
      "https://api.moonshot.ai/v1/users/me/balance",
    );
    expect(moonshotBalanceUrl("https://api.moonshot.ai/v1")).toBe(
      "https://api.moonshot.ai/v1/users/me/balance",
    );
    expect(moonshotBalanceUrl("https://api.moonshot.ai/anthropic")).toBe(
      "https://api.moonshot.ai/v1/users/me/balance",
    );
    expect(moonshotBalanceUrl("https://api.moonshot.cn/v1")).toBe(
      "https://api.moonshot.cn/v1/users/me/balance",
    );
    expect(moonshotBalanceUrl("https://api.moonshot.cn/anthropic")).toBe(
      "https://api.moonshot.cn/v1/users/me/balance",
    );
    expect(gatewayError(() => moonshotBalanceUrl("not a url")).code).toBe(
      "upstream_invalid_response",
    );
  });
});

describe("usage value helpers", () => {
  test("parseUrl and stripPathSuffixes", () => {
    expect(parseUrl("https://opencode.ai/inference/go")?.hostname).toBe("opencode.ai");
    expect(parseUrl("not a url")).toBeUndefined();
    expect(stripPathSuffixes("/go/openai/v1", ["/openai/v1", "/v1"])).toBe("/go");
    expect(stripPathSuffixes("/proxy/v1/anthropic/", ["/v1", "/anthropic"])).toBe("/proxy");
    expect(stripPathSuffixes("/other/v2", ["/v1"])).toBe("/other/v2");
  });

  test("isHost and isOpenCodeHost match exact hosts and subdomains only", () => {
    expect(isHost("opencode.ai", "opencode.ai")).toBe(true);
    expect(isHost("go.opencode.ai", "opencode.ai")).toBe(true);
    expect(isHost("GO.OPENCODE.AI", "opencode.ai")).toBe(true);
    expect(isHost("notopencode.ai", "opencode.ai")).toBe(false);
    expect(isHost("opencode.ai.evil.test", "opencode.ai")).toBe(false);
    expect(isOpenCodeHost("opencode.ai")).toBe(true);
    expect(isOpenCodeHost("api.opencode.ai")).toBe(true);
    expect(isOpenCodeHost("opencode.ai.evil.test")).toBe(false);
  });

  test("normalizeReset accepts ISO strings and unix seconds or milliseconds", () => {
    expect(normalizeReset("2027-01-02T11:14:59.000Z")).toBe("2027-01-02T11:14:59.000Z");
    expect(normalizeReset("2027-01-02T11:14:59Z")).toBe("2027-01-02T11:14:59.000Z");
    expect(normalizeReset(1_700_000_000)).toBe(FIXED_ISO);
    expect(normalizeReset(1_700_000_000_000)).toBe(FIXED_ISO);
    expect(normalizeReset(0)).toBeNull();
    expect(normalizeReset(-1)).toBeNull();
    expect(normalizeReset("not-a-date")).toBeNull();
    expect(normalizeReset(undefined)).toBeNull();
    expect(normalizeReset(null)).toBeNull();
  });

  test("normalizeReset returns null for values outside the Date range", () => {
    expect(normalizeReset(1e20)).toBeNull();
    expect(normalizeReset(8.64e15 + 1)).toBeNull();
    expect(normalizeReset(Number.POSITIVE_INFINITY)).toBeNull();
  });

  test("finiteNumber, clampPercent and compareStrings", () => {
    expect(finiteNumber(1.5)).toBe(1.5);
    expect(finiteNumber("2.5")).toBe(2.5);
    expect(finiteNumber(" 3 ")).toBe(3);
    expect(finiteNumber("")).toBeUndefined();
    expect(finiteNumber("abc")).toBeUndefined();
    expect(finiteNumber(null)).toBeUndefined();
    expect(finiteNumber(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(clampPercent(-5)).toBe(0);
    expect(clampPercent(50)).toBe(50);
    expect(clampPercent(150)).toBe(100);
    expect(compareStrings("alpha", "beta")).toBe(-1);
    expect(compareStrings("beta", "alpha")).toBe(1);
    expect(compareStrings("same", "same")).toBe(0);
  });
});

describe("OpenCode Go window normalization", () => {
  test("normalizes the usage envelope in rolling, weekly, monthly order", () => {
    const json = {
      usage: {
        monthly: { status: "ok", percent: 7, resetsAt: "2027-01-24T19:09:01.000Z" },
        rolling: { status: "ok", percent: 0, resetsAt: "2027-01-02T11:14:59.000Z" },
        weekly: { status: "ok", percent: 9, resetsAt: "2027-01-04T00:00:00.000Z" },
      },
    };
    expect(parseOpenCodeGoUsage(json)).toEqual({
      windows: [
        {
          id: "rolling",
          label: "rolling",
          percent: 0,
          status: "ok",
          resets_at: "2027-01-02T11:14:59.000Z",
        },
        {
          id: "weekly",
          label: "weekly",
          percent: 9,
          status: "ok",
          resets_at: "2027-01-04T00:00:00.000Z",
        },
        {
          id: "monthly",
          label: "monthly",
          percent: 7,
          status: "ok",
          resets_at: "2027-01-24T19:09:01.000Z",
        },
      ],
    });
  });

  test("accepts a bare window map and keeps unknown windows after known ones", () => {
    const result = parseOpenCodeGoUsage({
      zeta: { percent: 1 },
      monthly: { percent: 3 },
      rolling: { percent: 2 },
      alpha: { percent: 4 },
    });
    expect(result).toEqual({
      windows: [
        { id: "rolling", label: "rolling", percent: 2, status: "ok", resets_at: null },
        { id: "monthly", label: "monthly", percent: 3, status: "ok", resets_at: null },
        { id: "zeta", label: "zeta", percent: 1, status: "ok", resets_at: null },
        { id: "alpha", label: "alpha", percent: 4, status: "ok", resets_at: null },
      ],
    });
  });
});

describe("OpenCode Go window field normalization", () => {
  test("normalizes labels, statuses, percents and reset values", () => {
    const result = parseOpenCodeGoUsage({
      usage: {
        rolling: {
          label: "Rolling usage",
          percent: "12.5",
          status: "limited",
          resetsAt: "2027-01-02T11:14:59Z",
        },
        weekly: { label: "", percent: 100, status: "" },
        monthly: { label: 42, percent: 150, status: "ok", resetsAt: 1_700_000_000 },
        custom: { label: "Custom", percent: -5, resetsAt: 1_700_000_000_000 },
      },
    });
    expect(result).toEqual({
      windows: [
        {
          id: "rolling",
          label: "Rolling usage",
          percent: 12.5,
          status: "limited",
          resets_at: "2027-01-02T11:14:59.000Z",
        },
        { id: "weekly", label: "weekly", percent: 100, status: "rate-limited", resets_at: null },
        {
          id: "monthly",
          label: "monthly",
          percent: 100,
          status: "ok",
          resets_at: FIXED_ISO,
        },
        { id: "custom", label: "Custom", percent: 0, status: "ok", resets_at: FIXED_ISO },
      ],
    });
  });

  test("drops windows without a usable percent", () => {
    const result = parseOpenCodeGoUsage({
      usage: {
        rolling: { percent: "nope" },
        weekly: { percent: 5 },
        monthly: { percent: null },
        extra: "bad",
      },
    });
    expect(result).toEqual({
      windows: [{ id: "weekly", label: "weekly", percent: 5, status: "ok", resets_at: null }],
    });
  });

  test("normalizes non-positive, unparsable and out-of-range resets to null", () => {
    expect(parseOpenCodeGoUsage({ rolling: { percent: 1, resetsAt: 0 } }).windows).toEqual([
      { id: "rolling", label: "rolling", percent: 1, status: "ok", resets_at: null },
    ]);
    expect(
      parseOpenCodeGoUsage({ rolling: { percent: 1, resetsAt: -5 } }).windows?.[0]?.resets_at,
    ).toBeNull();
    expect(
      parseOpenCodeGoUsage({ rolling: { percent: 1, resetsAt: "not-a-date" } }).windows?.[0]
        ?.resets_at,
    ).toBeNull();
    expect(parseOpenCodeGoUsage({ rolling: { percent: 1, resetsAt: 1e20 } }).windows).toEqual([
      { id: "rolling", label: "rolling", percent: 1, status: "ok", resets_at: null },
    ]);
  });

  test("rejects payloads with no usable windows", () => {
    const empty = gatewayError(() => parseOpenCodeGoUsage({ usage: {} }));
    expect(empty.status).toBe(502);
    expect(empty.code).toBe("upstream_invalid_response");
    expect(empty.message).toContain("no usable windows");
    expect(
      gatewayError(() => parseOpenCodeGoUsage({ usage: { rolling: { percent: "bad" } } })).message,
    ).toContain("no usable windows");
    expect(gatewayError(() => parseOpenCodeGoUsage("nope")).message).toContain("not an object");
    gatewayError(() => parseOpenCodeGoUsage(null));
    gatewayError(() => parseOpenCodeGoUsage([]));
  });
});

const CONSOLE_HEADER =
  "day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens," +
  "cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd";

const MINIMAL_CONSOLE_HEADER =
  "provider,model,requests,input_tokens,output_tokens,cache_read_tokens," +
  "cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents";

function consoleCsv(header: string, ...rows: string[]): string {
  return [header, ...rows].join("\r\n");
}

const CONSOLE_ZERO_TOTALS = {
  requests: 0,
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_5m_tokens: 0,
  cache_write_1h_tokens: 0,
  cost_micro_cents: 0,
  cost_usd: 0,
};

describe("CSV parser", () => {
  test("parses CRLF rows, quoted cells, escaped quotes, commas, newlines and a BOM", () => {
    const text =
      '\uFEFFname,"note, with comma","say ""hi""","line\nbreak"\r\nA,1,2,3\r\nB,4,5,6\r\n';
    expect(parseCsvRows(text)).toEqual([
      ["name", "note, with comma", 'say "hi"', "line\nbreak"],
      ["A", "1", "2", "3"],
      ["B", "4", "5", "6"],
    ]);
  });

  test("drops empty lines, keeps empty cells and handles a header-only table", () => {
    expect(parseCsvRows("a,b\r\n\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsvRows("a,,c\r\n")).toEqual([["a", "", "c"]]);
    expect(parseCsvTable("a,b\r\n")).toEqual({ header: ["a", "b"], rows: [] });
    expect(parseCsvTable(" a , b \r\n1,2")).toEqual({ header: ["a", "b"], rows: [["1", "2"]] });
    expect(parseCsvTable("")).toBeUndefined();
    expect(parseCsvTable("\r\n\r\n")).toBeUndefined();
  });

  test("handles LF and CR row separators as well as CRLF", () => {
    expect(parseCsvRows("a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsvRows("a,b\r1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(parseCsvRows("a,b\r\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
});

describe("OpenCode Console CSV parser", () => {
  test("aggregates totals and groups rows by provider then model", () => {
    const rowFlash1 =
      "2027-01-02,member,acc_x,user@example.com,opencode-go,deepseek-v4.1-flash,1,205,170,0,0,0,13275,0.00013275";
    const rowSonnet =
      "2027-01-02,member,acc_y,user@example.com,openrouter,claude-sonnet,2,100,50,1,2,3,2500,0.000025";
    const rowFlash2 =
      "2027-01-03,member,acc_z,user@example.com,opencode-go,deepseek-v4.1-flash,1,10,20,0,0,0,500,99.99";
    const result = parseOpenCodeConsoleUsage(
      consoleCsv(CONSOLE_HEADER, rowFlash1, rowSonnet, rowFlash2),
      "30d",
    );
    expect(result).toEqual({
      range: "30d",
      totals: {
        requests: 4,
        input_tokens: 315,
        output_tokens: 240,
        cache_read_tokens: 1,
        cache_write_5m_tokens: 2,
        cache_write_1h_tokens: 3,
        cost_micro_cents: 16275,
        cost_usd: 0.00016275,
      },
      by_model: [
        {
          provider: "opencode-go",
          model: "deepseek-v4.1-flash",
          requests: 2,
          input_tokens: 215,
          output_tokens: 190,
          cache_read_tokens: 0,
          cache_write_5m_tokens: 0,
          cache_write_1h_tokens: 0,
          cost_micro_cents: 13775,
          cost_usd: 0.00013775,
        },
        {
          provider: "openrouter",
          model: "claude-sonnet",
          requests: 2,
          input_tokens: 100,
          output_tokens: 50,
          cache_read_tokens: 1,
          cache_write_5m_tokens: 2,
          cache_write_1h_tokens: 3,
          cost_micro_cents: 2500,
          cost_usd: 0.000025,
        },
      ],
    });
  });
});

describe("OpenCode Console CSV parsing edges", () => {
  test("handles a header-only export as zero totals with no models", () => {
    const result = parseOpenCodeConsoleUsage(`${CONSOLE_HEADER}\r\n`, "7d");
    expect(result).toEqual({ range: "7d", totals: CONSOLE_ZERO_TOTALS, by_model: [] });
  });

  test("parses CRLF, a BOM, quoted cells and computes cost_usd from micro-cents", () => {
    const csv = `\uFEFF${MINIMAL_CONSOLE_HEADER}\r\n"acme, inc","model-a",1,10,20,0,0,0,100\r\n`;
    expect(parseOpenCodeConsoleUsage(csv, "90d")).toEqual({
      range: "90d",
      totals: {
        requests: 1,
        input_tokens: 10,
        output_tokens: 20,
        cache_read_tokens: 0,
        cache_write_5m_tokens: 0,
        cache_write_1h_tokens: 0,
        cost_micro_cents: 100,
        cost_usd: 0.000001,
      },
      by_model: [
        {
          provider: "acme, inc",
          model: "model-a",
          requests: 1,
          input_tokens: 10,
          output_tokens: 20,
          cache_read_tokens: 0,
          cache_write_5m_tokens: 0,
          cache_write_1h_tokens: 0,
          cost_micro_cents: 100,
          cost_usd: 0.000001,
        },
      ],
    });
  });

  test("sorts by_model by provider then model in code-point order", () => {
    const csv = consoleCsv(
      MINIMAL_CONSOLE_HEADER,
      "zeta,b,1,0,0,0,0,0,0",
      "alpha,z,1,0,0,0,0,0,0",
      "alpha,a,1,0,0,0,0,0,0",
      "zeta,a,1,0,0,0,0,0,0",
    );
    const result = parseOpenCodeConsoleUsage(csv, "30d");
    expect(result.by_model?.map((entry) => `${entry.provider}/${entry.model}`)).toEqual([
      "alpha/a",
      "alpha/z",
      "zeta/a",
      "zeta/b",
    ]);
  });
});

describe("OpenCode Console CSV errors", () => {
  test("rejects empty exports and missing required columns", () => {
    expect(gatewayError(() => parseOpenCodeConsoleUsage("", "30d")).message).toContain("empty");
    const noModel = MINIMAL_CONSOLE_HEADER.replace(",model", "");
    const missingModel = gatewayError(() =>
      parseOpenCodeConsoleUsage(consoleCsv(noModel, "opencode-go,1,0,0,0,0,0,0"), "30d"),
    );
    expect(missingModel.status).toBe(502);
    expect(missingModel.code).toBe("upstream_invalid_response");
    expect(missingModel.message).toContain("missing required columns");
    const noCost = MINIMAL_CONSOLE_HEADER.replace(",cost_micro_cents", "");
    expect(
      gatewayError(() =>
        parseOpenCodeConsoleUsage(consoleCsv(noCost, "opencode-go,model-a,1,0,0,0,0,0"), "30d"),
      ).message,
    ).toContain("missing required columns");
  });

  test("rejects malformed or missing numeric cells and short rows", () => {
    const single = (row: string): GatewayError =>
      gatewayError(() => parseOpenCodeConsoleUsage(consoleCsv(MINIMAL_CONSOLE_HEADER, row), "30d"));
    expect(single("opencode-go,model-a,abc,0,0,0,0,0,0").message).toContain(
      "invalid requests value",
    );
    expect(single("opencode-go,model-a,1,0,0,0,0,0,abc").message).toContain(
      "invalid cost_micro_cents value",
    );
    expect(single("opencode-go,model-a,1,0,0,0,0,0,-5").message).toContain(
      "invalid cost_micro_cents value",
    );
    expect(single("opencode-go,model-a,1,0,0,0,0,0,").message).toContain(
      "missing cost_micro_cents",
    );
    expect(single("opencode-go,model-a,1,0,0,0,0,0").message).toContain("too few columns");
  });

  test("rejects rows with a missing provider or model", () => {
    const single = (row: string): GatewayError =>
      gatewayError(() => parseOpenCodeConsoleUsage(consoleCsv(MINIMAL_CONSOLE_HEADER, row), "30d"));
    expect(single(",model-a,1,0,0,0,0,0,0").message).toContain("missing provider or model");
    expect(single("opencode-go,,1,0,0,0,0,0,0").message).toContain("missing provider or model");
  });
});

const OPENROUTER_KEY_PAYLOAD = {
  data: {
    usage: 25.5,
    usage_daily: 25.5,
    usage_weekly: 25.5,
    usage_monthly: 25.5,
    byok_usage: 0,
    byok_usage_daily: 0,
    byok_usage_weekly: 0,
    byok_usage_monthly: 0,
    limit: 100,
    limit_remaining: 74.5,
    limit_reset: "monthly",
  },
};

const EXPECTED_SPEND: UsageSpend = {
  currency: "USD",
  ...OPENROUTER_KEY_PAYLOAD.data,
};

const OPENROUTER_CREDITS_PAYLOAD = {
  data: { total_credits: 100.5, total_usage: 25.75 },
};

const EXPECTED_CREDITS: UsageCredits = {
  currency: "USD",
  total_credits: 100.5,
  total_usage: 25.75,
};

describe("OpenRouter key and credits parsers", () => {
  test("maps every spend field and keeps null limits", () => {
    expect(parseOpenRouterKey(OPENROUTER_KEY_PAYLOAD)).toEqual(EXPECTED_SPEND);
    expect(
      parseOpenRouterKey({
        data: { usage: 1, limit: null, limit_remaining: null, limit_reset: null },
      }),
    ).toEqual({
      currency: "USD",
      usage: 1,
      limit: null,
      limit_remaining: null,
      limit_reset: null,
    });
  });

  test("accepts numeric strings and zero values", () => {
    expect(
      parseOpenRouterKey({
        data: { usage: "25.5", limit: "100", limit_remaining: "74.5", limit_reset: "monthly" },
      }),
    ).toEqual({
      currency: "USD",
      usage: 25.5,
      limit: 100,
      limit_remaining: 74.5,
      limit_reset: "monthly",
    });
    expect(parseOpenRouterKey({ data: { usage: 0, limit: null } })).toEqual({
      currency: "USD",
      usage: 0,
      limit: null,
    });
  });

  test("emits only the fields that are present", () => {
    expect(parseOpenRouterKey({ data: { usage_daily: 2, byok_usage: 1 } })).toEqual({
      currency: "USD",
      usage_daily: 2,
      byok_usage: 1,
    });
  });

  test("rejects payloads without usage or limit fields", () => {
    for (const json of [null, "x", [], {}, { data: {} }, { data: { label: "x" } }, { data: "x" }]) {
      const error = gatewayError(() => parseOpenRouterKey(json));
      expect(error.status).toBe(502);
      expect(error.code).toBe("upstream_invalid_response");
    }
    expect(gatewayError(() => parseOpenRouterKey({ data: {} })).message).toContain(
      "no usage or limit fields",
    );
    expect(gatewayError(() => parseOpenRouterKey({})).message).toContain("no data object");
  });
});

describe("OpenRouter key limit fields", () => {
  test("accepts limit_remaining-only and limit_reset-only payloads", () => {
    expect(parseOpenRouterKey({ data: { limit_remaining: 10 } })).toEqual({
      currency: "USD",
      limit_remaining: 10,
    });
    expect(parseOpenRouterKey({ data: { limit_remaining: null } })).toEqual({
      currency: "USD",
      limit_remaining: null,
    });
    expect(parseOpenRouterKey({ data: { limit_reset: "monthly" } })).toEqual({
      currency: "USD",
      limit_reset: "monthly",
    });
    expect(parseOpenRouterKey({ data: { limit_reset: null } })).toEqual({
      currency: "USD",
      limit_reset: null,
    });
  });
});

describe("OpenRouter credits parser", () => {
  test("maps credits totals and optional grants", () => {
    expect(
      parseOpenRouterCredits({
        data: { total_credits: 100.5, total_usage: 25.75, grant_credits: 10, grant_usage: 2 },
      }),
    ).toEqual({
      currency: "USD",
      total_credits: 100.5,
      total_usage: 25.75,
      grant_credits: 10,
      grant_usage: 2,
    });
    expect(parseOpenRouterCredits(OPENROUTER_CREDITS_PAYLOAD)).toEqual(EXPECTED_CREDITS);
    expect(parseOpenRouterCredits({ data: { total_credits: "0", total_usage: "0" } })).toEqual({
      currency: "USD",
      total_credits: 0,
      total_usage: 0,
    });
  });

  test("rejects credits payloads with missing or invalid totals", () => {
    for (const json of [
      null,
      "x",
      [],
      {},
      { data: {} },
      { data: { total_credits: 1 } },
      { data: { total_usage: 1 } },
      { data: { total_credits: "abc", total_usage: 1 } },
      { data: "x" },
    ]) {
      const error = gatewayError(() => parseOpenRouterCredits(json));
      expect(error.status).toBe(502);
      expect(error.code).toBe("upstream_invalid_response");
    }
    expect(
      gatewayError(() => parseOpenRouterCredits({ data: { total_credits: 1 } })).message,
    ).toContain("missing total_credits or total_usage");
  });
});

describe("fetchOpenRouterUsage partial failures", () => {
  test("returns only spend when the credits endpoint fails", async () => {
    const mock = startMockServer((request) =>
      request.path === "/api/v1/key"
        ? jsonResponse(OPENROUTER_KEY_PAYLOAD)
        : jsonResponse(
            { error: { message: "credits down", type: "server_error", code: null } },
            500,
          ),
    );
    servers.push(mock);
    const usage = await fetchOpenRouterUsage(fetchContext(`${mock.url}/api/v1`));
    expect(usage).toEqual({ spend: EXPECTED_SPEND });
    expect(
      mock.requests.map((request) => request.path).toSorted((a, b) => compareStrings(a, b)),
    ).toEqual(["/api/v1/credits", "/api/v1/key"]);
  });

  test("returns only credits when the key endpoint fails", async () => {
    const mock = startMockServer((request) =>
      request.path === "/api/v1/key"
        ? jsonResponse({ error: { message: "key down", type: "server_error", code: null } }, 500)
        : jsonResponse(OPENROUTER_CREDITS_PAYLOAD),
    );
    servers.push(mock);
    const usage = await fetchOpenRouterUsage(fetchContext(`${mock.url}/api/v1`));
    expect(usage).toEqual({ credits: EXPECTED_CREDITS });
  });

  test("returns the valid part when the other payload is invalid", async () => {
    const mock = startMockServer((request) =>
      request.path === "/api/v1/key"
        ? jsonResponse({ data: {} })
        : jsonResponse(OPENROUTER_CREDITS_PAYLOAD),
    );
    servers.push(mock);
    const usage = await fetchOpenRouterUsage(fetchContext(`${mock.url}/api/v1`));
    expect(usage).toEqual({ credits: EXPECTED_CREDITS });
  });

  test("rejects with a gateway error when both endpoints fail", async () => {
    const mock = startMockServer(() =>
      jsonResponse(
        { error: { message: "usage down", type: "server_error", code: "usage_down" } },
        500,
      ),
    );
    servers.push(mock);
    const error = await rejection(fetchOpenRouterUsage(fetchContext(`${mock.url}/api/v1`)));
    expect(error.status).toBe(500);
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("usage_down");
    expect(error.message).toBe("[openai] usage down");
  });
});

describe("DeepSeek balance parser", () => {
  test("normalizes numeric strings and is_available", () => {
    expect(
      parseDeepSeekBalance({
        is_available: true,
        balance_infos: [
          {
            currency: "CNY",
            total_balance: "110.00",
            granted_balance: "10.00",
            topped_up_balance: "100.00",
          },
        ],
      }),
    ).toEqual({
      is_available: true,
      balances: [
        { currency: "CNY", total_balance: 110, granted_balance: 10, topped_up_balance: 100 },
      ],
    });
  });

  test("accepts numbers, omits missing fields and keeps multiple currencies", () => {
    expect(
      parseDeepSeekBalance({
        is_available: false,
        balance_infos: [
          { currency: "USD", total_balance: 5, granted_balance: 0 },
          { currency: "CNY", total_balance: 110 },
        ],
      }),
    ).toEqual({
      is_available: false,
      balances: [
        { currency: "USD", total_balance: 5, granted_balance: 0 },
        { currency: "CNY", total_balance: 110 },
      ],
    });
  });

  test("drops unusable entries and accepts an empty balance list", () => {
    expect(parseDeepSeekBalance({ balance_infos: [] })).toEqual({ balances: [] });
    expect(
      parseDeepSeekBalance({
        balance_infos: [{ total_balance: 5 }, { currency: "CNY", total_balance: "x" }],
      }),
    ).toEqual({ balances: [{ currency: "CNY" }] });
  });

  test("rejects invalid balance payloads", () => {
    for (const json of [
      null,
      "x",
      [],
      {},
      { balance_infos: "x" },
      { balance_infos: {} },
      { balance_infos: [{}] },
      { balance_infos: [{ total_balance: 5 }] },
    ]) {
      const error = gatewayError(() => parseDeepSeekBalance(json));
      expect(error.status).toBe(502);
      expect(error.code).toBe("upstream_invalid_response");
    }
    expect(gatewayError(() => parseDeepSeekBalance({})).message).toContain(
      "no balance_infos array",
    );
    expect(gatewayError(() => parseDeepSeekBalance({ balance_infos: [{}] })).message).toContain(
      "no usable balance entries",
    );
  });
});

describe("Moonshot balance parser", () => {
  test("normalizes the live payload", () => {
    expect(
      parseMoonshotBalance({
        code: 0,
        data: { available_balance: 100.0, voucher_balance: 0.0, cash_balance: 100.0 },
        status: true,
      }),
    ).toEqual({
      balances: [
        { currency: "USD", available_balance: 100, voucher_balance: 0, cash_balance: 100 },
      ],
    });
  });

  test("accepts numeric strings, zero values and missing optional fields", () => {
    expect(parseMoonshotBalance({ data: { available_balance: "12.5", cash_balance: 0 } })).toEqual({
      balances: [{ currency: "USD", available_balance: 12.5, cash_balance: 0 }],
    });
    expect(parseMoonshotBalance({ data: { available_balance: 1 } })).toEqual({
      balances: [{ currency: "USD", available_balance: 1 }],
    });
  });

  test("rejects failed codes, status false and missing or unusable data", () => {
    for (const json of [
      null,
      "x",
      [],
      {},
      { data: {} },
      { code: 1, data: { available_balance: 1 } },
      { code: 1001, data: { available_balance: 1 } },
      { status: false, data: { available_balance: 1 } },
      { data: { available_balance: "bad" } },
      { data: "x" },
    ]) {
      const error = gatewayError(() => parseMoonshotBalance(json));
      expect(error.status).toBe(502);
      expect(error.code).toBe("upstream_invalid_response");
    }
    expect(
      gatewayError(() => parseMoonshotBalance({ code: 1, data: { available_balance: 1 } })).message,
    ).toContain("Moonshot balance request failed");
    expect(gatewayError(() => parseMoonshotBalance({})).message).toContain("no data object");
    expect(gatewayError(() => parseMoonshotBalance({ data: {} })).message).toContain(
      "no usable balance fields",
    );
  });
});

describe("Moonshot balance code validation", () => {
  test("rejects a non-zero code even when it is a numeric string", () => {
    const error = gatewayError(() =>
      parseMoonshotBalance({ code: "1", data: { available_balance: 1 }, status: true }),
    );
    expect(error.status).toBe(502);
    expect(error.code).toBe("upstream_invalid_response");
    expect(error.message).toBe("Moonshot balance request failed");
  });

  test("accepts a zero numeric-string code", () => {
    expect(
      parseMoonshotBalance({ code: "0", data: { available_balance: 1 }, status: true }),
    ).toEqual({
      balances: [{ currency: "USD", available_balance: 1 }],
    });
  });
});

describe("parseUsageRange", () => {
  test("defaults to 30d and accepts supported ranges", () => {
    expect(parseUsageRange(undefined)).toBe("30d");
    expect(parseUsageRange("")).toBe("30d");
    expect(parseUsageRange("   ")).toBe("30d");
    expect(parseUsageRange("7d")).toBe("7d");
    expect(parseUsageRange("30d")).toBe("30d");
    expect(parseUsageRange("90d")).toBe("90d");
    expect(parseUsageRange(" 7d ")).toBe("7d");
  });

  test("rejects unsupported ranges with 400 invalid_range", () => {
    for (const raw of ["14d", "1d", "7", "7D", "daily"]) {
      const error = gatewayError(() => parseUsageRange(raw));
      expect(error.status).toBe(400);
      expect(error.type).toBe("invalid_request_error");
      expect(error.code).toBe("invalid_range");
      expect(error.message).toBe(`Invalid usage range '${raw}'. Expected one of: 7d, 30d, 90d.`);
    }
  });
});

const OK_ENTRY: ProviderUsageOk = {
  provider: "go",
  kind: "auto",
  source: "opencode-go",
  status: "ok",
  fetched_at: "2027-01-02T06:00:00.000Z",
  usage: {
    windows: [{ id: "rolling", label: "rolling", percent: 0, status: "ok", resets_at: null }],
  },
};

const ERROR_ENTRY: ProviderUsageError = {
  provider: "deepseek",
  kind: "openai-chat",
  source: "deepseek",
  status: "error",
  fetched_at: "2027-01-02T06:00:01.000Z",
  error: {
    status: 500,
    type: "server_error",
    code: "upstream_invalid_response",
    message: "[openai] boom",
  },
};

describe("formatUsageResponse", () => {
  test("wraps entries with object and generated_at", () => {
    expect(formatUsageResponse([OK_ENTRY, ERROR_ENTRY], 1_700_000_000_000)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [OK_ENTRY, ERROR_ENTRY],
    });
  });

  test("returns an empty data array and copies the input array", () => {
    const entries: ProviderUsage[] = [];
    const body = formatUsageResponse(entries, 0);
    expect(body).toEqual({
      object: "usage",
      generated_at: "1970-01-01T00:00:00.000Z",
      data: [],
    });
    expect(body.data).not.toBe(entries);
  });
});
