export interface OpenAIErrorBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}

export interface GatewayErrorOptions {
  status: number;
  message: string;
  type?: string;
  code?: string | null;
  param?: string | null;
  cause?: unknown;
}

/**
 * An error that should be returned to a downstream client using the
 * OpenAI-compatible error envelope.
 */
export class GatewayError extends Error {
  readonly status: number;
  readonly type: string;
  readonly code: string | null;
  readonly param: string | null;

  constructor(options: GatewayErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "GatewayError";
    this.status = options.status;
    this.type = options.type ?? errorTypeForStatus(options.status);
    this.code = options.code ?? null;
    this.param = options.param ?? null;
  }

  toBody(): OpenAIErrorBody {
    return {
      error: {
        message: this.message,
        type: this.type,
        param: this.param,
        code: this.code,
      },
    };
  }
}

export function errorTypeForStatus(status: number): string {
  if (status === 400 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 409) return "conflict_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

export function toGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  if (error instanceof Error) {
    return new GatewayError({ status: 500, message: error.message, cause: error });
  }
  return new GatewayError({ status: 500, message: String(error) });
}

export function badRequest(message: string, code?: string): GatewayError {
  return new GatewayError({ status: 400, message, type: "invalid_request_error", code });
}

export function unauthorized(message: string): GatewayError {
  return new GatewayError({
    status: 401,
    message,
    type: "invalid_request_error",
    code: "invalid_api_key",
  });
}

export function modelNotFound(model: string): GatewayError {
  return new GatewayError({
    status: 404,
    message: `The model '${model}' does not exist or is not configured in ModelMadoguchi.`,
    type: "invalid_request_error",
    code: "model_not_found",
  });
}
