import type { UpstreamAdapter, UpstreamRequest } from "../adapters/types";
import { GatewayError } from "../errors";
import type { ResolvedTarget } from "../routing/types";
import { parseJson } from "../util/json";

export interface UpstreamSendOptions {
  signal: AbortSignal;
  timeoutMs: number;
}

export interface UpstreamHandle {
  response: Response;
  cleanup: () => void;
  timedOut: () => boolean;
}

/**
 * Send a prepared upstream request and convert transport/HTTP failures into
 * GatewayErrors. The timeout covers response headers for streaming requests
 * and the full body for non-streaming requests (call cleanup after reading).
 */
export async function sendUpstream(
  adapter: UpstreamAdapter,
  target: ResolvedTarget,
  request: UpstreamRequest,
  options: UpstreamSendOptions,
): Promise<UpstreamHandle> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, options.timeoutMs);
  const signal = AbortSignal.any([options.signal, timeoutController.signal]);
  let response: Response;
  try {
    const method = request.method ?? "POST";
    const init: RequestInit = {
      method,
      headers: request.headers,
      signal,
    };
    if (method !== "GET") init.body = request.body;
    response = await fetch(request.url, init);
  } catch (error) {
    clearTimeout(timer);
    if (options.signal.aborted) {
      throw new GatewayError({
        status: 499,
        message: "Client closed request",
        type: "client_closed_request",
        code: "client_closed_request",
      });
    }
    if (timedOut) {
      throw new GatewayError({
        status: 504,
        message: `Upstream request to provider "${target.providerName}" timed out after ${options.timeoutMs}ms`,
        type: "server_error",
        code: "upstream_timeout",
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new GatewayError({
      status: 502,
      message: `Upstream request to provider "${target.providerName}" failed: ${message}`,
      type: "server_error",
      code: "upstream_unreachable",
      cause: error,
    });
  }
  if (!response.ok) {
    const rawText = await response.text().catch(() => "");
    clearTimeout(timer);
    const json = parseJson(rawText);
    throw adapter.parseError(response.status, json, rawText);
  }
  return {
    response,
    cleanup: () => clearTimeout(timer),
    timedOut: () => timedOut,
  };
}

export async function readUpstreamJson(
  handle: UpstreamHandle,
  target: ResolvedTarget,
): Promise<unknown> {
  try {
    return await handle.response.json();
  } catch (error) {
    if (handle.timedOut()) {
      throw new GatewayError({
        status: 504,
        message: `Upstream response from provider "${target.providerName}" timed out`,
        type: "server_error",
        code: "upstream_timeout",
      });
    }
    throw new GatewayError({
      status: 502,
      message: `Upstream response from provider "${target.providerName}" was not valid JSON`,
      type: "server_error",
      code: "upstream_invalid_json",
      cause: error,
    });
  } finally {
    handle.cleanup();
  }
}

/** Read an upstream response body as text, converting timeouts and read failures. */
export async function readUpstreamText(
  handle: UpstreamHandle,
  target: ResolvedTarget,
): Promise<string> {
  try {
    return await handle.response.text();
  } catch (error) {
    if (handle.timedOut()) {
      throw new GatewayError({
        status: 504,
        message: `Upstream response from provider "${target.providerName}" timed out`,
        type: "server_error",
        code: "upstream_timeout",
      });
    }
    throw new GatewayError({
      status: 502,
      message: `Upstream response from provider "${target.providerName}" could not be read`,
      type: "server_error",
      code: "upstream_invalid_response",
      cause: error,
    });
  } finally {
    handle.cleanup();
  }
}
