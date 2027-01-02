import { openAIChatAdapter } from "../adapters/openai-chat";
import type { UpstreamRequest } from "../adapters/types";
import type { ResolvedTarget } from "../routing/types";
import {
  readUpstreamJson,
  readUpstreamText,
  sendUpstream,
  type UpstreamHandle,
} from "../server/upstream";

const NEVER_ABORT = new AbortController().signal;

function bearerValue(apiKey: string | undefined): string | undefined {
  return apiKey !== undefined && apiKey.length > 0 ? `Bearer ${apiKey}` : undefined;
}

/**
 * Build headers for an upstream usage request: provider headers first, then
 * the resolved Bearer key (replacing any conflicting Authorization header) and
 * the requested accept type.
 */
export function usageHeaders(target: ResolvedTarget, accept: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const bearer = bearerValue(target.apiKey);
  for (const [key, value] of Object.entries(target.provider.headers)) {
    const lower = key.toLowerCase();
    if (lower === "accept") continue;
    if (bearer !== undefined && lower === "authorization") continue;
    headers[key] = value;
  }
  if (bearer !== undefined) headers.Authorization = bearer;
  headers.accept = accept;
  return headers;
}

async function sendUsageGet(
  target: ResolvedTarget,
  url: string,
  accept: string,
  timeoutMs: number,
): Promise<UpstreamHandle> {
  const request: UpstreamRequest = {
    method: "GET",
    url,
    headers: usageHeaders(target, accept),
    body: "",
  };
  return await sendUpstream(openAIChatAdapter, target, request, {
    signal: NEVER_ABORT,
    timeoutMs,
  });
}

export async function fetchUsageJson(
  target: ResolvedTarget,
  url: string,
  timeoutMs: number,
): Promise<unknown> {
  const handle = await sendUsageGet(target, url, "application/json", timeoutMs);
  return await readUpstreamJson(handle, target);
}

export async function fetchUsageText(
  target: ResolvedTarget,
  url: string,
  timeoutMs: number,
): Promise<string> {
  const handle = await sendUsageGet(
    target,
    url,
    "text/csv, text/plain;q=0.9, */*;q=0.1",
    timeoutMs,
  );
  return await readUpstreamText(handle, target);
}
