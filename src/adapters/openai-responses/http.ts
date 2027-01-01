import type { ResolvedTarget } from "../../routing/types";
import { setHeader } from "../../util/headers";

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
    setHeader(headers, "Authorization", `Bearer ${target.apiKey}`);
  }
  setHeader(headers, "content-type", "application/json");
  setHeader(headers, "accept", stream ? "text/event-stream" : "application/json");
  return headers;
}
