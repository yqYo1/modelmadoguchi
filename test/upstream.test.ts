import { afterEach, describe, expect, test } from "bun:test";
import type { UpstreamAdapter, UpstreamRequest } from "../src/adapters/types";
import type { ProviderConfig } from "../src/config/schema";
import { GatewayError } from "../src/errors";
import type { IRStreamEvent } from "../src/ir/types";
import type { ResolvedTarget } from "../src/routing/types";
import {
  readUpstreamJson,
  readUpstreamText,
  sendUpstream,
  type UpstreamHandle,
} from "../src/server/upstream";
import { jsonResponse, startMockServer, type MockServer } from "./helpers/mock-upstream";

interface CapturedParseError {
  status: number;
  json: unknown;
  rawText: string;
}

const servers: MockServer[] = [];
const NO_EVENTS: IRStreamEvent[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
});

function mockServer(handler: Parameters<typeof startMockServer>[0]): MockServer {
  const server = startMockServer(handler);
  servers.push(server);
  return server;
}

function makeTarget(baseUrl = "http://127.0.0.1:1/v1"): ResolvedTarget {
  const provider: ProviderConfig = {
    name: "mock",
    kind: "openai-chat",
    baseUrl,
    headers: {},
    timeoutMs: 5000,
    maxTokensField: "max_completion_tokens",
    anthropicVersion: "2023-06-01",
    sendSamplingParams: true,
    defaultMaxTokens: 8192,
  };
  return { providerName: "mock", provider, model: "test-model" };
}

function stubAdapter(captured: CapturedParseError[] = []): UpstreamAdapter {
  return {
    kind: "openai-chat",
    buildRequest: () => ({ url: "http://example.invalid", headers: {}, body: "{}" }),
    parseResponse: () => ({ content: [], finishReason: "stop" }),
    parseStream: async function* () {
      for (const event of NO_EVENTS) yield event;
    },
    parseError: (status, json, rawText) => {
      captured.push({ status, json, rawText });
      return new GatewayError({ status, message: `upstream error ${status}` });
    },
  };
}

function requestFor(url: string): UpstreamRequest {
  return {
    url,
    headers: { "content-type": "application/json", "x-test": "1" },
    body: '{"hello":"world"}',
  };
}

function sendOptions(timeoutMs = 5000): { signal: AbortSignal; timeoutMs: number } {
  return { signal: new AbortController().signal, timeoutMs };
}

async function rejection(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GatewayError) return error;
    throw error;
  }
  throw new Error("Expected promise to reject with GatewayError");
}

describe("sendUpstream requests", () => {
  test("sends a POST with headers and body and returns the response", async () => {
    const server = mockServer(() => jsonResponse({ ok: true }));
    const handle = await sendUpstream(
      stubAdapter(),
      makeTarget(server.url),
      requestFor(`${server.url}/chat`),
      sendOptions(),
    );
    expect(handle.response.status).toBe(200);
    expect(await handle.response.json()).toEqual({ ok: true });
    expect(handle.timedOut()).toBe(false);
    handle.cleanup();
    expect(server.requests).toHaveLength(1);
    const recorded = server.requests[0];
    expect(recorded?.method).toBe("POST");
    expect(recorded?.path).toBe("/chat");
    expect(recorded?.headers.get("x-test")).toBe("1");
    expect(recorded?.headers.get("content-type")).toBe("application/json");
    expect(recorded?.rawBody).toBe('{"hello":"world"}');
  });

  test("sends GET requests without a body when method is GET", async () => {
    const server = mockServer(() => jsonResponse({ data: [] }));
    const handle = await sendUpstream(
      stubAdapter(),
      makeTarget(server.url),
      {
        method: "GET",
        url: `${server.url}/models`,
        headers: { "x-test": "1" },
        body: "",
      },
      sendOptions(),
    );
    expect(handle.response.status).toBe(200);
    handle.cleanup();
    const recorded = server.requests[0];
    expect(recorded?.method).toBe("GET");
    expect(recorded?.path).toBe("/models");
    expect(recorded?.rawBody).toBe("");
    expect(recorded?.headers.get("x-test")).toBe("1");
  });
});

describe("sendUpstream HTTP error mapping", () => {
  test("maps non-2xx JSON responses through adapter.parseError", async () => {
    const body = { error: { message: "slow down", type: "rate_limit_error" } };
    const server = mockServer(() => jsonResponse(body, 429));
    const captured: CapturedParseError[] = [];
    const error = await rejection(
      sendUpstream(
        stubAdapter(captured),
        makeTarget(server.url),
        requestFor(`${server.url}/chat`),
        sendOptions(),
      ),
    );
    expect(error.status).toBe(429);
    expect(error.message).toBe("upstream error 429");
    expect(captured).toEqual([{ status: 429, json: body, rawText: JSON.stringify(body) }]);
  });

  test("passes raw text and undefined JSON for non-JSON error bodies", async () => {
    const server = mockServer(() => new Response("bad gateway", { status: 502 }));
    const captured: CapturedParseError[] = [];
    const error = await rejection(
      sendUpstream(
        stubAdapter(captured),
        makeTarget(server.url),
        requestFor(`${server.url}/chat`),
        sendOptions(),
      ),
    );
    expect(error.status).toBe(502);
    expect(captured).toEqual([{ status: 502, json: undefined, rawText: "bad gateway" }]);
  });
});

describe("sendUpstream transport errors", () => {
  test("maps transport failures to 502 upstream_unreachable", async () => {
    const error = await rejection(
      sendUpstream(
        stubAdapter(),
        makeTarget(),
        requestFor("http://127.0.0.1:1/v1/chat"),
        sendOptions(),
      ),
    );
    expect(error.status).toBe(502);
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("upstream_unreachable");
    expect(error.message).toContain('provider "mock"');
    expect(error.message).toContain("failed:");
  });

  test("maps header timeouts to 504 upstream_timeout", async () => {
    const server = mockServer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return jsonResponse({ ok: true });
    });
    const error = await rejection(
      sendUpstream(
        stubAdapter(),
        makeTarget(server.url),
        requestFor(`${server.url}/chat`),
        sendOptions(25),
      ),
    );
    expect(error.status).toBe(504);
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("upstream_timeout");
    expect(error.message).toContain('provider "mock"');
    expect(error.message).toContain("timed out after 25ms");
  });

  test("maps client aborts to 499 client_closed_request", async () => {
    const server = mockServer(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return jsonResponse({ ok: true });
    });
    const controller = new AbortController();
    const pending = sendUpstream(
      stubAdapter(),
      makeTarget(server.url),
      requestFor(`${server.url}/chat`),
      { signal: controller.signal, timeoutMs: 5000 },
    );
    setTimeout(() => controller.abort(), 15);
    const error = await rejection(pending);
    expect(error.status).toBe(499);
    expect(error.type).toBe("client_closed_request");
    expect(error.code).toBe("client_closed_request");
  });
});

describe("readUpstreamJson success and invalid JSON", () => {
  test("parses a JSON body", async () => {
    const server = mockServer(() => jsonResponse({ answer: 42 }));
    const target = makeTarget(server.url);
    const handle = await sendUpstream(
      stubAdapter(),
      target,
      requestFor(`${server.url}/chat`),
      sendOptions(),
    );
    expect(await readUpstreamJson(handle, target)).toEqual({ answer: 42 });
  });

  test("maps invalid JSON bodies to 502 upstream_invalid_json", async () => {
    const server = mockServer(() => new Response("not json", { status: 200 }));
    const target = makeTarget(server.url);
    const handle = await sendUpstream(
      stubAdapter(),
      target,
      requestFor(`${server.url}/chat`),
      sendOptions(),
    );
    const error = await rejection(readUpstreamJson(handle, target));
    expect(error.status).toBe(502);
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("upstream_invalid_json");
    expect(error.message).toContain('provider "mock"');
  });
});

describe("readUpstreamJson timeouts", () => {
  test("maps a timed-out handle to 504 upstream_timeout", async () => {
    const handle: UpstreamHandle = {
      response: new Response("not json", { status: 200 }),
      cleanup: () => undefined,
      timedOut: () => true,
    };
    const error = await rejection(readUpstreamJson(handle, makeTarget()));
    expect(error.status).toBe(504);
    expect(error.code).toBe("upstream_timeout");
    expect(error.message).toContain("timed out");
  });

  test("maps a body read timeout to 504 upstream_timeout", async () => {
    const encoder = new TextEncoder();
    const server = mockServer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("{"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const target = makeTarget(server.url);
    const handle = await sendUpstream(
      stubAdapter(),
      target,
      requestFor(`${server.url}/chat`),
      sendOptions(25),
    );
    const error = await rejection(readUpstreamJson(handle, target));
    expect(error.status).toBe(504);
    expect(error.code).toBe("upstream_timeout");
  });
});

describe("readUpstreamText success and read failures", () => {
  test("reads a text response body such as CSV", async () => {
    const server = mockServer(() => new Response("a,b\r\n1,2\r\n", { status: 200 }));
    const target = makeTarget(server.url);
    const handle = await sendUpstream(
      stubAdapter(),
      target,
      { method: "GET", url: `${server.url}/export`, headers: {}, body: "" },
      sendOptions(),
    );
    expect(await readUpstreamText(handle, target)).toBe("a,b\r\n1,2\r\n");
  });

  test("maps body read failures to 502 upstream_invalid_response", async () => {
    const handle: UpstreamHandle = {
      response: new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("read failed"));
          },
        }),
        { status: 200 },
      ),
      cleanup: () => undefined,
      timedOut: () => false,
    };
    const error = await rejection(readUpstreamText(handle, makeTarget()));
    expect(error.status).toBe(502);
    expect(error.type).toBe("server_error");
    expect(error.code).toBe("upstream_invalid_response");
    expect(error.message).toContain('provider "mock"');
  });
});

describe("readUpstreamText timeouts", () => {
  test("maps a timed-out handle to 504 upstream_timeout", async () => {
    const handle: UpstreamHandle = {
      response: new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new Error("read failed"));
          },
        }),
        { status: 200 },
      ),
      cleanup: () => undefined,
      timedOut: () => true,
    };
    const error = await rejection(readUpstreamText(handle, makeTarget()));
    expect(error.status).toBe(504);
    expect(error.code).toBe("upstream_timeout");
    expect(error.message).toContain("timed out");
  });

  test("maps a body read timeout to 504 upstream_timeout", async () => {
    const encoder = new TextEncoder();
    const server = mockServer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("partial"));
            },
          }),
          { status: 200, headers: { "content-type": "text/csv" } },
        ),
    );
    const target = makeTarget(server.url);
    const handle = await sendUpstream(
      stubAdapter(),
      target,
      { method: "GET", url: `${server.url}/export`, headers: {}, body: "" },
      sendOptions(25),
    );
    const error = await rejection(readUpstreamText(handle, target));
    expect(error.status).toBe(504);
    expect(error.code).toBe("upstream_timeout");
  });
});
