import { describe, expect, test } from "bun:test";
import {
  badRequest,
  errorTypeForStatus,
  GatewayError,
  modelNotFound,
  toGatewayError,
  unauthorized,
} from "../src/errors";

describe("GatewayError", () => {
  test("derives type from status by default", () => {
    const error = new GatewayError({ status: 429, message: "slow down" });
    expect(error.status).toBe(429);
    expect(error.type).toBe("rate_limit_error");
    expect(error.code).toBeNull();
    expect(error.param).toBeNull();
    expect(error.message).toBe("slow down");
    expect(error.name).toBe("GatewayError");
    expect(error instanceof Error).toBe(true);
  });

  test("honours explicit type, code, param and cause", () => {
    const cause = new Error("root cause");
    const error = new GatewayError({
      status: 400,
      message: "bad",
      type: "custom_error",
      code: "bad_code",
      param: "model",
      cause,
    });
    expect(error.type).toBe("custom_error");
    expect(error.code).toBe("bad_code");
    expect(error.param).toBe("model");
    expect(error.cause).toBe(cause);
  });

  test("builds the OpenAI error envelope", () => {
    const error = new GatewayError({
      status: 404,
      message: "missing",
      type: "invalid_request_error",
      code: "model_not_found",
      param: "model",
    });
    expect(error.toBody()).toEqual({
      error: {
        message: "missing",
        type: "invalid_request_error",
        param: "model",
        code: "model_not_found",
      },
    });
  });
});

describe("errorTypeForStatus", () => {
  test("maps statuses to OpenAI error types", () => {
    expect(errorTypeForStatus(400)).toBe("invalid_request_error");
    expect(errorTypeForStatus(422)).toBe("invalid_request_error");
    expect(errorTypeForStatus(401)).toBe("authentication_error");
    expect(errorTypeForStatus(403)).toBe("permission_error");
    expect(errorTypeForStatus(404)).toBe("not_found_error");
    expect(errorTypeForStatus(409)).toBe("conflict_error");
    expect(errorTypeForStatus(429)).toBe("rate_limit_error");
    expect(errorTypeForStatus(500)).toBe("server_error");
    expect(errorTypeForStatus(502)).toBe("server_error");
    expect(errorTypeForStatus(503)).toBe("server_error");
    expect(errorTypeForStatus(529)).toBe("server_error");
  });

  test("falls back to invalid_request_error for unmapped statuses", () => {
    expect(errorTypeForStatus(418)).toBe("invalid_request_error");
    expect(errorTypeForStatus(499)).toBe("invalid_request_error");
    expect(errorTypeForStatus(0)).toBe("invalid_request_error");
  });
});

describe("toGatewayError", () => {
  test("returns GatewayError instances unchanged", () => {
    const error = new GatewayError({ status: 400, message: "bad" });
    expect(toGatewayError(error)).toBe(error);
  });

  test("wraps generic errors as 500 server errors", () => {
    const cause = new Error("boom");
    const wrapped = toGatewayError(cause);
    expect(wrapped.status).toBe(500);
    expect(wrapped.type).toBe("server_error");
    expect(wrapped.message).toBe("boom");
    expect(wrapped.cause).toBe(cause);
  });

  test("wraps non-errors as 500 server errors with a stringified message", () => {
    expect(toGatewayError("boom").message).toBe("boom");
    expect(toGatewayError(42).message).toBe("42");
    expect(toGatewayError(null).message).toBe("null");
  });
});

describe("error constructors", () => {
  test("badRequest creates a 400 invalid_request_error", () => {
    const error = badRequest("bad input");
    expect(error.status).toBe(400);
    expect(error.type).toBe("invalid_request_error");
    expect(error.code).toBeNull();
    expect(error.message).toBe("bad input");
    expect(badRequest("bad input", "bad_code").code).toBe("bad_code");
  });

  test("unauthorized creates a 401 invalid_api_key error", () => {
    const error = unauthorized("missing key");
    expect(error.status).toBe(401);
    expect(error.type).toBe("invalid_request_error");
    expect(error.code).toBe("invalid_api_key");
    expect(error.message).toBe("missing key");
  });

  test("modelNotFound creates a 404 model_not_found error", () => {
    const error = modelNotFound("gpt-nope");
    expect(error.status).toBe(404);
    expect(error.type).toBe("invalid_request_error");
    expect(error.code).toBe("model_not_found");
    expect(error.message).toContain("gpt-nope");
  });
});
