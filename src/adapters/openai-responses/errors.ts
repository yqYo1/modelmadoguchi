import { GatewayError, errorTypeForStatus } from "../../errors";
import { getRecord, getString, isRecord } from "../../util/json";

const PROVIDER_LABEL = "openai";

export function openAIErrorMessage(message: string): string {
  return `[${PROVIDER_LABEL}] ${message}`;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function errorFromRecord(status: number, record: Record<string, unknown>): GatewayError {
  const message = getString(record, "message");
  const type = getString(record, "type");
  const text =
    message !== undefined && message.length > 0 ? message : `Upstream returned HTTP ${status}`;
  return new GatewayError({
    status,
    message: openAIErrorMessage(text),
    type: type !== undefined && type.length > 0 ? type : errorTypeForStatus(status),
    code: stringOrNull(record.code),
    param: stringOrNull(record.param),
  });
}

/**
 * Map an OpenAI error payload (`{error:{message,type,param,code}}`) to a
 * GatewayError, preserving the upstream HTTP status. Falls back to the raw
 * body when the payload is not a recognizable error envelope.
 */
export function parseOpenAIError(status: number, json: unknown, rawText: string): GatewayError {
  if (isRecord(json)) {
    const nested = getRecord(json, "error");
    if (nested !== undefined) return errorFromRecord(status, nested);
    const directMessage = getString(json, "message");
    if (directMessage !== undefined && directMessage.length > 0) {
      return new GatewayError({ status, message: openAIErrorMessage(directMessage) });
    }
    const stringError = getString(json, "error");
    if (stringError !== undefined && stringError.length > 0) {
      return new GatewayError({ status, message: openAIErrorMessage(stringError) });
    }
  }
  const raw = rawText.trim().slice(0, 500);
  return new GatewayError({
    status,
    message: openAIErrorMessage(raw.length > 0 ? raw : `Upstream returned HTTP ${status}`),
  });
}

/** Map a `response.failed` event's response object to a GatewayError. */
export function errorFromFailedResponse(
  response: Record<string, unknown> | undefined,
): GatewayError {
  const errorValue = response !== undefined ? response.error : undefined;
  if (errorValue !== undefined && errorValue !== null) {
    return parseOpenAIError(502, { error: errorValue }, "");
  }
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage("Response failed"),
    type: "server_error",
    code: "response_failed",
  });
}

/** Map a named `error` SSE event payload to a GatewayError. */
export function errorFromStreamErrorEvent(payload: Record<string, unknown>): GatewayError {
  const nested = getRecord(payload, "error");
  if (nested !== undefined) return parseOpenAIError(502, payload, "");
  const message = getString(payload, "message");
  return new GatewayError({
    status: 502,
    message: openAIErrorMessage(
      message !== undefined && message.length > 0 ? message : "Upstream stream error",
    ),
    type: "server_error",
    code: getString(payload, "code") ?? null,
    param: getString(payload, "param") ?? null,
  });
}
