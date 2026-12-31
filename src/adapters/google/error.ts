import { GatewayError, errorTypeForStatus } from "../../errors";
import { getNumber, getRecord, getString, isRecord } from "../../util/json";

const GOOGLE_STATUS_CODES: Readonly<Record<string, number>> = {
  INVALID_ARGUMENT: 400,
  FAILED_PRECONDITION: 400,
  OUT_OF_RANGE: 400,
  UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  ABORTED: 409,
  RESOURCE_EXHAUSTED: 429,
  CANCELLED: 499,
  UNKNOWN: 500,
  INTERNAL: 500,
  DATA_LOSS: 500,
  UNIMPLEMENTED: 501,
  UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 504,
};

function resolveStatus(
  httpStatus: number,
  code: number | undefined,
  statusName: string | undefined,
): number {
  if (code !== undefined && Number.isInteger(code) && code >= 400 && code <= 599) return code;
  if (statusName !== undefined) {
    const mapped = GOOGLE_STATUS_CODES[statusName];
    if (mapped !== undefined) return mapped;
  }
  return httpStatus;
}

function errorRecordOf(json: unknown): Record<string, unknown> | undefined {
  return isRecord(json) ? getRecord(json, "error") : undefined;
}

function errorMessage(
  errorRecord: Record<string, unknown> | undefined,
  rawText: string,
  status: number,
): string {
  const message = errorRecord === undefined ? undefined : getString(errorRecord, "message");
  if (message !== undefined && message.length > 0) return `[google] ${message}`;
  const fallback = rawText.trim();
  if (fallback.length > 0) return `[google] ${fallback.slice(0, 500)}`;
  return `[google] HTTP ${status}`;
}

export function parseGoogleError(status: number, json: unknown, rawText: string): GatewayError {
  const errorRecord = errorRecordOf(json);
  const code = errorRecord === undefined ? undefined : getNumber(errorRecord, "code");
  const statusName = errorRecord === undefined ? undefined : getString(errorRecord, "status");
  const resolvedStatus = resolveStatus(status, code, statusName);
  return new GatewayError({
    status: resolvedStatus,
    message: errorMessage(errorRecord, rawText, resolvedStatus),
    type: errorTypeForStatus(resolvedStatus),
    code: statusName ?? null,
  });
}

/** Map a Gemini error payload (also used for in-stream error frames). */
export function googleErrorFromJson(json: unknown, fallbackStatus = 500): GatewayError {
  return parseGoogleError(fallbackStatus, json, "");
}
