import { GatewayError, errorTypeForStatus } from "../../errors";
import { getRecord, getString, isRecord } from "../../util/json";

const ANTHROPIC_ERROR_STATUS: Readonly<Record<string, number>> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  conflict_error: 409,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 503,
};

function resolveStatus(status: number, errorType: string | undefined): number {
  if (errorType !== undefined) {
    const mapped = ANTHROPIC_ERROR_STATUS[errorType];
    if (mapped !== undefined) return mapped;
  }
  if (status === 529) return 503;
  return status;
}

function errorRecordOf(json: unknown): Record<string, unknown> | undefined {
  return isRecord(json) ? getRecord(json, "error") : undefined;
}

function errorMessage(
  errorRecord: Record<string, unknown> | undefined,
  rawText: string,
  status: number,
): string {
  if (errorRecord !== undefined) {
    const message = getString(errorRecord, "message");
    if (message !== undefined && message.length > 0) return `[anthropic] ${message}`;
    return `[anthropic] Upstream returned HTTP ${status}`;
  }
  const raw = rawText.trim().slice(0, 500);
  return `[anthropic] ${raw.length > 0 ? raw : `Upstream returned HTTP ${status}`}`;
}

export function parseAnthropicError(status: number, json: unknown, rawText: string): GatewayError {
  const errorRecord = errorRecordOf(json);
  const errorType = errorRecord === undefined ? undefined : getString(errorRecord, "type");
  const resolvedStatus = resolveStatus(status, errorType);
  return new GatewayError({
    status: resolvedStatus,
    message: errorMessage(errorRecord, rawText, resolvedStatus),
    type: errorTypeForStatus(resolvedStatus),
  });
}

/** Map an Anthropic error payload (also used for in-stream `error` events). */
export function anthropicErrorFromJson(json: unknown, fallbackStatus = 500): GatewayError {
  return parseAnthropicError(fallbackStatus, json, "");
}

/** Map a named `error` SSE event payload to a GatewayError. */
export function anthropicStreamErrorEvent(payload: Record<string, unknown>): GatewayError {
  if (getRecord(payload, "error") !== undefined) return parseAnthropicError(500, payload, "");
  return new GatewayError({
    status: 502,
    message: "[anthropic] Upstream stream error",
    type: "server_error",
    code: "upstream_stream_error",
  });
}
