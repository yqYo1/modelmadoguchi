import { afterEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import { createApp } from "../src/app";
import { type Config, parseConfig } from "../src/config/schema";
import type { Logger } from "../src/server/log";
import { isRecord } from "../src/util/json";
import { apiGet, DOWNSTREAM_KEY, FIXED_NOW_MS, responseJson, routingHandler } from "./helpers/e2e";
import {
  jsonResponse,
  type MockHandler,
  type MockServer,
  sleep,
  startMockServer,
} from "./helpers/mock-upstream";

const USAGE_KEY = "sk-usage-test";
const USAGE_ENV: Readonly<Record<string, string>> = { USAGE_KEY };
const FIXED_ISO = new Date(FIXED_NOW_MS).toISOString();

const GO_USAGE_BODY = {
  usage: {
    rolling: { status: "ok", percent: 0, resetsAt: "2027-01-02T11:14:59.000Z" },
    weekly: { status: "ok", percent: 9, resetsAt: "2027-01-04T00:00:00.000Z" },
    monthly: { status: "ok", percent: 7, resetsAt: "2027-01-24T19:09:01.000Z" },
  },
};

const GO_USAGE = {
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
};

const CONSOLE_HEADER =
  "day,user_type,user_id,user_name,provider,model,requests,input_tokens,output_tokens," +
  "cache_read_tokens,cache_write_5m_tokens,cache_write_1h_tokens,cost_micro_cents,cost_usd";

const CONSOLE_ROW =
  "2027-01-02,member,acc_x,user@example.com,opencode-go,deepseek-v4.1-flash," +
  "1,205,170,0,0,0,13275,0.00013275";

const CONSOLE_CSV = `${CONSOLE_HEADER}\r\n${CONSOLE_ROW}\r\n`;

const CONSOLE_TOTALS = {
  requests: 1,
  input_tokens: 205,
  output_tokens: 170,
  cache_read_tokens: 0,
  cache_write_5m_tokens: 0,
  cache_write_1h_tokens: 0,
  cost_micro_cents: 13275,
  cost_usd: 0.00013275,
};

const CONSOLE_USAGE = {
  range: "30d",
  totals: CONSOLE_TOTALS,
  by_model: [{ provider: "opencode-go", model: "deepseek-v4.1-flash", ...CONSOLE_TOTALS }],
};

const OPENROUTER_KEY_BODY = {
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

const OPENROUTER_CREDITS_BODY = { data: { total_credits: 100.5, total_usage: 25.75 } };

const OPENROUTER_USAGE = {
  spend: { currency: "USD", ...OPENROUTER_KEY_BODY.data },
  credits: { currency: "USD", ...OPENROUTER_CREDITS_BODY.data },
};

const DEEPSEEK_BODY = {
  is_available: true,
  balance_infos: [
    {
      currency: "CNY",
      total_balance: "110.00",
      granted_balance: "10.00",
      topped_up_balance: "100.00",
    },
  ],
};

const DEEPSEEK_USAGE = {
  balances: [{ currency: "CNY", total_balance: 110, granted_balance: 10, topped_up_balance: 100 }],
  is_available: true,
};

const MOONSHOT_BODY = {
  code: 0,
  data: { available_balance: 100.0, voucher_balance: 0.0, cash_balance: 100.0 },
  status: true,
};

const MOONSHOT_USAGE = {
  balances: [{ currency: "USD", available_balance: 100, voucher_balance: 0, cash_balance: 100 }],
};

interface RawConfig {
  providers: Record<string, unknown>;
  usage?: Record<string, unknown>;
}

interface UsageE2E {
  app: Hono;
  mock: MockServer;
  config: Config;
  warnings: string[];
  setNow(ms: number): void;
}

interface UsageBody {
  object: unknown;
  generated_at: unknown;
  data: Record<string, unknown>[];
}

const servers: MockServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function startUsageE2E(handler: MockHandler, rawFor: (baseUrl: string) => RawConfig): UsageE2E {
  const mock = startMockServer(handler);
  servers.push(mock);
  let currentNow = FIXED_NOW_MS;
  const raw = rawFor(mock.url);
  const warnings: string[] = [];
  const logger: Logger = {
    info: () => undefined,
    warn: (message) => warnings.push(message),
    error: () => undefined,
  };
  const config = parseConfig(
    {
      auth: { api_keys: [DOWNSTREAM_KEY] },
      providers: raw.providers,
      ...(raw.usage === undefined ? {} : { usage: raw.usage }),
    },
    { env: USAGE_ENV },
  ).config;
  const app = createApp({
    config,
    env: USAGE_ENV,
    now: () => currentNow,
    logger,
  });
  return {
    app,
    mock,
    config,
    warnings,
    setNow: (ms) => {
      currentNow = ms;
    },
  };
}

function usageProvider(
  baseUrl: string,
  usageApi: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "openai-chat",
    base_url: baseUrl,
    api_key_env: "USAGE_KEY",
    usage_api: usageApi,
    ...extra,
  };
}

function autoProvider(
  baseUrl: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    kind: "auto",
    base_url: baseUrl,
    api_key_env: "USAGE_KEY",
    ...extra,
  };
}

function okEntry(
  provider: string,
  kind: string,
  source: string,
  usage: unknown,
): Record<string, unknown> {
  return { provider, kind, source, status: "ok", fetched_at: FIXED_ISO, usage };
}

function errorEntry(
  provider: string,
  kind: string,
  source: string,
  error: Record<string, unknown>,
): Record<string, unknown> {
  return { provider, kind, source, status: "error", fetched_at: FIXED_ISO, error };
}

function csvResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { "content-type": "text/csv" } });
}

async function usageBody(response: Response): Promise<UsageBody> {
  const body = await responseJson(response);
  if (!Array.isArray(body.data)) throw new Error("usage data is not an array");
  const entries: Record<string, unknown>[] = [];
  for (const entry of body.data) {
    if (!isRecord(entry)) throw new Error("usage entry is not an object");
    entries.push(entry);
  }
  return { object: body.object, generated_at: body.generated_at, data: entries };
}

function entryAt(body: UsageBody, index: number): Record<string, unknown> {
  const entry = body.data[index];
  if (entry === undefined) throw new Error(`test setup: usage entry ${index} missing`);
  return entry;
}

describe("GET /v1/usage authentication", () => {
  test("rejects requests without a valid downstream key", async () => {
    const { app, mock } = startUsageE2E(routingHandler({}), (baseUrl) => ({
      providers: { go: autoProvider(`${baseUrl}/go`) },
    }));
    const missing = await apiGet(app, "/v1/usage", null);
    expect(missing.status).toBe(401);
    expect(await responseJson(missing)).toEqual({
      error: {
        message: "Missing Authorization header. Provide 'Authorization: Bearer <key>'.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_api_key",
      },
    });
    const wrong = await apiGet(app, "/v1/usage", "Bearer wrong-key");
    expect(wrong.status).toBe(401);
    expect((await responseJson(wrong)).error).toMatchObject({
      code: "invalid_api_key",
      message: "Incorrect API key provided.",
    });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("GET /v1/usage opencode sources", () => {
  test("aggregates an opencode-go provider", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/inference/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({
        providers: {
          go: usageProvider(`${baseUrl}/inference/go/openai/v1`, "opencode-go"),
        },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("go", "openai-chat", "opencode-go", GO_USAGE)],
    });
    const request = mock.requests[0];
    expect(request?.method).toBe("GET");
    expect(request?.path).toBe("/inference/go/v1/usage");
    expect(request?.query).toBe("");
    expect(request?.headers.get("authorization")).toBe(`Bearer ${USAGE_KEY}`);
    expect(request?.headers.get("accept")).toBe("application/json");
  });

  test("aggregates an opencode-console provider from CSV", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/console/api/v2/usage/export": () => csvResponse(CONSOLE_CSV) }),
      (baseUrl) => ({
        providers: { console: usageProvider(`${baseUrl}/console/api`, "opencode-console") },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("console", "openai-chat", "opencode-console", CONSOLE_USAGE)],
    });
    const request = mock.requests[0];
    expect(request?.path).toBe("/console/api/v2/usage/export");
    expect(request?.query).toBe("?range=30d");
    expect(request?.headers.get("accept")).toContain("text/csv");
    expect(request?.headers.get("authorization")).toBe(`Bearer ${USAGE_KEY}`);
  });
});

describe("GET /v1/usage openrouter and balance sources", () => {
  test("aggregates an openrouter provider from key and credits", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({
        "/api/v1/key": () => jsonResponse(OPENROUTER_KEY_BODY),
        "/api/v1/credits": () => jsonResponse(OPENROUTER_CREDITS_BODY),
      }),
      (baseUrl) => ({
        providers: { openrouter: usageProvider(`${baseUrl}/api/v1`, "openrouter") },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("openrouter", "openai-chat", "openrouter", OPENROUTER_USAGE)],
    });
    expect(
      mock.requests.map((request) => request.path).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["/api/v1/credits", "/api/v1/key"]);
    for (const request of mock.requests) {
      expect(request.headers.get("authorization")).toBe(`Bearer ${USAGE_KEY}`);
      expect(request.headers.get("accept")).toBe("application/json");
    }
  });

  test("aggregates a deepseek provider", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/user/balance": () => jsonResponse(DEEPSEEK_BODY) }),
      (baseUrl) => ({
        providers: { deepseek: usageProvider(`${baseUrl}/beta`, "deepseek") },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("deepseek", "openai-chat", "deepseek", DEEPSEEK_USAGE)],
    });
    expect(mock.requests.map((request) => request.path)).toEqual(["/user/balance"]);
  });

  test("aggregates a moonshot provider", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/v1/users/me/balance": () => jsonResponse(MOONSHOT_BODY) }),
      (baseUrl) => ({
        providers: { moonshot: usageProvider(`${baseUrl}/anthropic`, "moonshot") },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("moonshot", "openai-chat", "moonshot", MOONSHOT_USAGE)],
    });
    expect(mock.requests.map((request) => request.path)).toEqual(["/v1/users/me/balance"]);
  });
});

describe("GET /v1/usage auto providers", () => {
  test("detects opencode-go for an auto provider from its /go base path", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({ providers: { go: autoProvider(`${baseUrl}/go`) } }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("go", "auto", "opencode-go", GO_USAGE)],
    });
    expect(mock.requests[0]?.path).toBe("/go/v1/usage");
  });

  test("detects opencode-console for an auto provider from its /console/api base path", async () => {
    const { app } = startUsageE2E(
      routingHandler({ "/console/api/v2/usage/export": () => csvResponse(CONSOLE_CSV) }),
      (baseUrl) => ({ providers: { console: autoProvider(`${baseUrl}/console/api`) } }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("console", "auto", "opencode-console", CONSOLE_USAGE)],
    });
  });

  test("returns empty data when no provider has a usage source", async () => {
    const { app, mock } = startUsageE2E(routingHandler({}), (baseUrl) => ({
      providers: {
        plain: { kind: "openai-chat", base_url: `${baseUrl}/v1`, api_key_env: "USAGE_KEY" },
        disabled: usageProvider(`${baseUrl}/go`, "none"),
        autoDisabled: autoProvider(`${baseUrl}/go`, { usage_api: "none" }),
      },
    }));
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await responseJson(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [],
    });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("GET /v1/usage aggregation", () => {
  test("aggregates providers in config order and omits unsupported ones", async () => {
    const routes = {
      "/moonshot/v1/users/me/balance": () => jsonResponse(MOONSHOT_BODY),
      "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY),
      "/deepseek/user/balance": () => jsonResponse(DEEPSEEK_BODY),
      "/console/api/v2/usage/export": () => csvResponse(CONSOLE_CSV),
      "/openrouter/api/v1/key": () => jsonResponse(OPENROUTER_KEY_BODY),
      "/openrouter/api/v1/credits": () => jsonResponse(OPENROUTER_CREDITS_BODY),
    };
    const { app, mock } = startUsageE2E(routingHandler(routes), (baseUrl) => ({
      providers: {
        moonshot: usageProvider(`${baseUrl}/moonshot`, "moonshot"),
        plain: { kind: "openai-chat", base_url: `${baseUrl}/plain/v1`, api_key_env: "USAGE_KEY" },
        go: autoProvider(`${baseUrl}/go`),
        deepseek: usageProvider(`${baseUrl}/deepseek`, "deepseek"),
        disabled: usageProvider(`${baseUrl}/disabled`, "none"),
        console: usageProvider(`${baseUrl}/console/api`, "opencode-console"),
        openrouter: usageProvider(`${baseUrl}/openrouter/api/v1`, "openrouter"),
      },
    }));
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [
        okEntry("moonshot", "openai-chat", "moonshot", MOONSHOT_USAGE),
        okEntry("go", "auto", "opencode-go", GO_USAGE),
        okEntry("deepseek", "openai-chat", "deepseek", DEEPSEEK_USAGE),
        okEntry("console", "openai-chat", "opencode-console", CONSOLE_USAGE),
        okEntry("openrouter", "openai-chat", "openrouter", OPENROUTER_USAGE),
      ],
    });
    expect(mock.requests).toHaveLength(6);
  });
});

describe("GET /v1/usage range handling", () => {
  test("forwards range to opencode-console only and echoes it", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({
        "/console/api/v2/usage/export": () => csvResponse(CONSOLE_CSV),
        "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY),
      }),
      (baseUrl) => ({
        providers: {
          console: usageProvider(`${baseUrl}/console/api`, "opencode-console"),
          go: autoProvider(`${baseUrl}/go`),
        },
      }),
    );
    const response = await apiGet(app, "/v1/usage?range=7d");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [
        okEntry("console", "openai-chat", "opencode-console", { ...CONSOLE_USAGE, range: "7d" }),
        okEntry("go", "auto", "opencode-go", GO_USAGE),
      ],
    });
    const consoleRequest = mock.requests.find(
      (request) => request.path === "/console/api/v2/usage/export",
    );
    expect(consoleRequest?.query).toBe("?range=7d");
    const goRequest = mock.requests.find((request) => request.path === "/go/v1/usage");
    expect(goRequest?.query).toBe("");
  });

  test("rejects an unsupported range with 400 invalid_range", async () => {
    const { app, mock } = startUsageE2E(routingHandler({}), (baseUrl) => ({
      providers: { go: autoProvider(`${baseUrl}/go`) },
    }));
    const response = await apiGet(app, "/v1/usage?range=14d");
    expect(response.status).toBe(400);
    expect(await responseJson(response)).toEqual({
      error: {
        message: "Invalid usage range '14d'. Expected one of: 7d, 30d, 90d.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_range",
      },
    });
    expect(mock.requests).toHaveLength(0);
  });
});

describe("GET /v1/usage per-provider errors", () => {
  test("returns 200 with error entries while other providers succeed", async () => {
    const { app, warnings } = startUsageE2E(
      routingHandler({
        "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY),
        "/deepseek/user/balance": () =>
          jsonResponse(
            {
              error: {
                message: "upstream exploded",
                type: "server_error",
                code: "internal_error",
              },
            },
            500,
          ),
        "/moonshot/v1/users/me/balance": () =>
          jsonResponse(
            { error: { message: "bad key", type: "authentication_error", code: null } },
            401,
          ),
      }),
      (baseUrl) => ({
        providers: {
          go: autoProvider(`${baseUrl}/go`),
          deepseek: usageProvider(`${baseUrl}/deepseek`, "deepseek"),
          moonshot: usageProvider(`${baseUrl}/moonshot`, "moonshot"),
        },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [
        okEntry("go", "auto", "opencode-go", GO_USAGE),
        errorEntry("deepseek", "openai-chat", "deepseek", {
          status: 500,
          type: "server_error",
          code: "internal_error",
          message: "[openai] upstream exploded",
        }),
        errorEntry("moonshot", "openai-chat", "moonshot", {
          status: 401,
          type: "authentication_error",
          code: null,
          message: "[openai] bad key",
        }),
      ],
    });
    expect(warnings.some((warning) => warning.includes('provider "deepseek"'))).toBe(true);
    expect(warnings.some((warning) => warning.includes('provider "moonshot"'))).toBe(true);
  });
});

describe("GET /v1/usage missing keys and timeouts", () => {
  test("reports a missing upstream key without making a request", async () => {
    const { app, mock, warnings } = startUsageE2E(
      routingHandler({ "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({
        providers: {
          missing: {
            kind: "openai-chat",
            base_url: `${baseUrl}/missing`,
            api_key_env: "USAGE_MISSING_KEY",
            usage_api: "opencode-go",
          },
          go: autoProvider(`${baseUrl}/go`),
        },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(await usageBody(response)).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [
        errorEntry("missing", "openai-chat", "opencode-go", {
          status: 500,
          type: "server_error",
          code: "upstream_api_key_missing",
          message:
            'Upstream API key is not configured: environment variable USAGE_MISSING_KEY for provider "missing"',
        }),
        okEntry("go", "auto", "opencode-go", GO_USAGE),
      ],
    });
    expect(mock.requests.map((request) => request.path)).toEqual(["/go/v1/usage"]);
    expect(warnings.some((warning) => warning.includes('provider "missing"'))).toBe(true);
  });

  test("applies usage.timeout_ms to upstream requests", async () => {
    const { app } = startUsageE2E(
      async () => {
        await sleep(250);
        return jsonResponse(GO_USAGE_BODY);
      },
      (baseUrl) => ({
        providers: { go: autoProvider(`${baseUrl}/go`) },
        usage: { timeout_ms: 25 },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    const body = await usageBody(response);
    expect(entryAt(body, 0)).toEqual(
      errorEntry("go", "auto", "opencode-go", {
        status: 504,
        type: "server_error",
        code: "upstream_timeout",
        message: 'Upstream request to provider "go" timed out after 25ms',
      }),
    );
  });
});

describe("GET /v1/usage upstream headers", () => {
  test("sends provider headers and replaces Authorization with the Bearer key", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({
        providers: {
          go: usageProvider(`${baseUrl}/go`, "opencode-go", {
            headers: {
              "x-opencode-session": "ses_test",
              "X-Custom": "value",
              Authorization: "Bearer stale-token",
            },
          }),
        },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    const request = mock.requests[0];
    expect(request?.headers.get("x-opencode-session")).toBe("ses_test");
    expect(request?.headers.get("x-custom")).toBe("value");
    expect(request?.headers.get("authorization")).toBe(`Bearer ${USAGE_KEY}`);
    expect(request?.headers.get("accept")).toBe("application/json");
  });

  test("keeps a literal provider Authorization header when no key env is set", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({
        providers: {
          go: {
            kind: "openai-chat",
            base_url: `${baseUrl}/go`,
            usage_api: "opencode-go",
            headers: { Authorization: "Bearer sidecar-token" },
          },
        },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(mock.requests[0]?.headers.get("authorization")).toBe("Bearer sidecar-token");
  });
});

describe("GET /v1/usage caching", () => {
  test("serves cached results within ttl_seconds and refetches after the ttl", async () => {
    const { app, mock, setNow } = startUsageE2E(
      routingHandler({ "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({
        providers: { go: autoProvider(`${baseUrl}/go`) },
        usage: { ttl_seconds: 60 },
      }),
    );
    const first = await usageBody(await apiGet(app, "/v1/usage"));
    expect(first).toEqual({
      object: "usage",
      generated_at: FIXED_ISO,
      data: [okEntry("go", "auto", "opencode-go", GO_USAGE)],
    });
    expect(mock.requests).toHaveLength(1);

    setNow(FIXED_NOW_MS + 30_000);
    const second = await usageBody(await apiGet(app, "/v1/usage"));
    expect(second.generated_at).toBe(new Date(FIXED_NOW_MS + 30_000).toISOString());
    expect(entryAt(second, 0).fetched_at).toBe(FIXED_ISO);
    expect(entryAt(second, 0).usage).toEqual(GO_USAGE);
    expect(mock.requests).toHaveLength(1);

    setNow(FIXED_NOW_MS + 61_000);
    const third = await usageBody(await apiGet(app, "/v1/usage"));
    const thirdIso = new Date(FIXED_NOW_MS + 61_000).toISOString();
    expect(third.generated_at).toBe(thirdIso);
    expect(entryAt(third, 0).fetched_at).toBe(thirdIso);
    expect(mock.requests).toHaveLength(2);
  });

  test("fetches on every request when ttl_seconds is 0", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/go/v1/usage": () => jsonResponse(GO_USAGE_BODY) }),
      (baseUrl) => ({ providers: { go: autoProvider(`${baseUrl}/go`) } }),
    );
    await apiGet(app, "/v1/usage");
    await apiGet(app, "/v1/usage");
    await apiGet(app, "/v1/usage");
    expect(mock.requests).toHaveLength(3);
  });
});

describe("GET /v1/usage cache details", () => {
  test("does not cache provider errors", async () => {
    let calls = 0;
    const { app, mock } = startUsageE2E(
      (request) => {
        if (request.path !== "/go/v1/usage") return jsonResponse({}, 404);
        calls += 1;
        if (calls === 1) {
          return jsonResponse(
            { error: { message: "boom", type: "server_error", code: null } },
            500,
          );
        }
        return jsonResponse(GO_USAGE_BODY);
      },
      (baseUrl) => ({
        providers: { go: autoProvider(`${baseUrl}/go`) },
        usage: { ttl_seconds: 60 },
      }),
    );
    const first = await usageBody(await apiGet(app, "/v1/usage"));
    expect(entryAt(first, 0).status).toBe("error");
    const second = await usageBody(await apiGet(app, "/v1/usage"));
    expect(entryAt(second, 0).status).toBe("ok");
    expect(entryAt(second, 0).usage).toEqual(GO_USAGE);
    expect(mock.requests).toHaveLength(2);
  });

  test("keys the cache by range for opencode-console", async () => {
    const { app, mock } = startUsageE2E(
      routingHandler({ "/console/api/v2/usage/export": () => csvResponse(CONSOLE_CSV) }),
      (baseUrl) => ({
        providers: { console: usageProvider(`${baseUrl}/console/api`, "opencode-console") },
        usage: { ttl_seconds: 60 },
      }),
    );
    const seven = await usageBody(await apiGet(app, "/v1/usage?range=7d"));
    expect(entryAt(seven, 0).usage).toEqual({ ...CONSOLE_USAGE, range: "7d" });
    const thirty = await usageBody(await apiGet(app, "/v1/usage?range=30d"));
    expect(entryAt(thirty, 0).usage).toEqual(CONSOLE_USAGE);
    const sevenAgain = await usageBody(await apiGet(app, "/v1/usage?range=7d"));
    expect(entryAt(sevenAgain, 0).usage).toEqual({ ...CONSOLE_USAGE, range: "7d" });
    expect(mock.requests.map((request) => request.query)).toEqual(["?range=7d", "?range=30d"]);
  });
});

describe("GET /v1/usage cache isolation", () => {
  test("caches each provider under its own name", async () => {
    const betaUsageBody = {
      usage: {
        rolling: { status: "ok", percent: 42, resetsAt: "2027-01-02T11:14:59.000Z" },
      },
    };
    const betaUsage = {
      windows: [
        {
          id: "rolling",
          label: "rolling",
          percent: 42,
          status: "ok",
          resets_at: "2027-01-02T11:14:59.000Z",
        },
      ],
    };
    const { app, mock } = startUsageE2E(
      routingHandler({
        "/alpha/v1/usage": () => jsonResponse(GO_USAGE_BODY),
        "/beta/v1/usage": () => jsonResponse(betaUsageBody),
      }),
      (baseUrl) => ({
        providers: {
          alpha: usageProvider(`${baseUrl}/alpha`, "opencode-go"),
          beta: usageProvider(`${baseUrl}/beta`, "opencode-go"),
        },
        usage: { ttl_seconds: 60 },
      }),
    );
    const expected = {
      object: "usage",
      generated_at: FIXED_ISO,
      data: [
        okEntry("alpha", "openai-chat", "opencode-go", GO_USAGE),
        okEntry("beta", "openai-chat", "opencode-go", betaUsage),
      ],
    };
    expect(await usageBody(await apiGet(app, "/v1/usage"))).toEqual(expected);
    expect(
      mock.requests.map((request) => request.path).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["/alpha/v1/usage", "/beta/v1/usage"]);

    expect(await usageBody(await apiGet(app, "/v1/usage"))).toEqual(expected);
    expect(mock.requests).toHaveLength(2);
  });
});

describe("GET /v1/usage timestamps", () => {
  test("captures generated_at before the fetch and fetched_at after it", async () => {
    let advance: () => void = () => undefined;
    const { app, setNow } = startUsageE2E(
      (request) => {
        if (request.path !== "/go/v1/usage") return jsonResponse({}, 404);
        advance();
        return jsonResponse(GO_USAGE_BODY);
      },
      (baseUrl) => ({ providers: { go: autoProvider(`${baseUrl}/go`) } }),
    );
    advance = () => setNow(FIXED_NOW_MS + 5_000);
    const body = await usageBody(await apiGet(app, "/v1/usage"));
    expect(body.generated_at).toBe(FIXED_ISO);
    expect(entryAt(body, 0).fetched_at).toBe(new Date(FIXED_NOW_MS + 5_000).toISOString());
    expect(entryAt(body, 0).usage).toEqual(GO_USAGE);
  });
});

describe("GET /v1/usage OpenRouter partial responses", () => {
  test("returns the available part when one endpoint fails", async () => {
    const { app } = startUsageE2E(
      routingHandler({
        "/api/v1/key": () =>
          jsonResponse({ error: { message: "key down", type: "server_error", code: null } }, 500),
        "/api/v1/credits": () => jsonResponse(OPENROUTER_CREDITS_BODY),
      }),
      (baseUrl) => ({
        providers: { openrouter: usageProvider(`${baseUrl}/api/v1`, "openrouter") },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(entryAt(await usageBody(response), 0)).toEqual(
      okEntry("openrouter", "openai-chat", "openrouter", {
        credits: OPENROUTER_USAGE.credits,
      }),
    );
  });

  test("returns an error entry when both endpoints fail", async () => {
    const failure = () =>
      jsonResponse(
        { error: { message: "usage down", type: "server_error", code: "usage_down" } },
        500,
      );
    const { app } = startUsageE2E(
      routingHandler({ "/api/v1/key": failure, "/api/v1/credits": failure }),
      (baseUrl) => ({
        providers: { openrouter: usageProvider(`${baseUrl}/api/v1`, "openrouter") },
      }),
    );
    const response = await apiGet(app, "/v1/usage");
    expect(response.status).toBe(200);
    expect(entryAt(await usageBody(response), 0)).toEqual({
      provider: "openrouter",
      kind: "openai-chat",
      source: "openrouter",
      status: "error",
      fetched_at: FIXED_ISO,
      error: {
        status: 500,
        type: "server_error",
        code: "usage_down",
        message: "[openai] usage down",
      },
    });
  });
});
