import { describe, expect, test } from "bun:test";
import { GatewayError } from "../src/errors";
import { errorResponse, jsonResponse, sseResponse } from "../src/server/response";
import { streamFromChunks } from "./helpers/streams";

describe("jsonResponse", () => {
  test("serializes JSON with a charset content type", async () => {
    const response = jsonResponse({ ok: true });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await response.json()).toEqual({ ok: true });
  });

  test("honours custom status codes", async () => {
    const response = jsonResponse({ error: "x" }, 418);
    expect(response.status).toBe(418);
    expect(await response.json()).toEqual({ error: "x" });
  });
});

describe("errorResponse", () => {
  test("uses the GatewayError status and envelope", async () => {
    const error = new GatewayError({
      status: 429,
      message: "slow down",
      type: "rate_limit_error",
      code: "slow_down",
    });
    const response = errorResponse(error);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: {
        message: "slow down",
        type: "rate_limit_error",
        param: null,
        code: "slow_down",
      },
    });
  });
});

describe("sseResponse", () => {
  test("sets streaming headers and streams the body", async () => {
    const response = sseResponse(streamFromChunks(["data: a\n\n", "data: b\n\n"]));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("connection")).toBe("keep-alive");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(await response.text()).toBe("data: a\n\ndata: b\n\n");
  });
});
