import type { ResolvedTarget } from "../../routing/types";

/** Join a configured base URL with an endpoint path. */
export function openAIEndpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

/**
 * Build upstream headers: provider headers first, then bearer auth and the
 * JSON/SSE defaults so they win over conflicting provider overrides.
 */
export function buildOpenAIHeaders(
  target: ResolvedTarget,
  stream: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { ...target.provider.headers };
  if (target.apiKey !== undefined && target.apiKey.length > 0) {
    headers.Authorization = `Bearer ${target.apiKey}`;
  }
  headers["content-type"] = "application/json";
  headers.accept = stream ? "text/event-stream" : "application/json";
  return headers;
}
