import { getRecord, isRecord } from "../util/json";
import { fetchUsageJson } from "./http";
import type { NormalizedUsage, UsageFetchContext, UsageWindow } from "./types";
import {
  buildUsageUrl,
  clampPercent,
  invalidUsage,
  isOpenCodeHost,
  normalizeReset,
  parseUrl,
  readFiniteNumber,
  stripPathSuffixes,
} from "./util";

const GO_SUFFIXES = ["/openai/v1", "/anthropic/v1", "/google/v1beta", "/v1"] as const;

const KNOWN_WINDOWS = ["rolling", "weekly", "monthly"] as const;

function openCodeGoPath(url: URL): string {
  const path = stripPathSuffixes(url.pathname, GO_SUFFIXES);
  if (isOpenCodeHost(url.hostname) && (path === "/console" || path.startsWith("/console/"))) {
    return "/inference/go";
  }
  return path;
}

export function openCodeGoUsageUrl(baseUrl: string): string {
  const url = parseUrl(baseUrl);
  if (url === undefined) throw invalidUsage(`Invalid base URL for OpenCode Go usage: ${baseUrl}`);
  return buildUsageUrl(baseUrl, `${openCodeGoPath(url)}/v1/usage`);
}

function parseWindow(id: string, value: unknown): UsageWindow | undefined {
  if (!isRecord(value)) return undefined;
  const percentValue = readFiniteNumber(value, "percent");
  if (percentValue === undefined) return undefined;
  const percent = clampPercent(percentValue);
  const labelValue = value.label;
  const label = typeof labelValue === "string" && labelValue.length > 0 ? labelValue : id;
  const statusValue = value.status;
  const status =
    typeof statusValue === "string" && statusValue.length > 0
      ? statusValue
      : percent >= 100
        ? "rate-limited"
        : "ok";
  return { id, label, percent, status, resets_at: normalizeReset(value.resetsAt) };
}

function usageWindowMap(json: unknown): Record<string, unknown> | undefined {
  if (!isRecord(json)) return undefined;
  return getRecord(json, "usage") ?? json;
}

/** Normalize an OpenCode Go `/v1/usage` payload into quota windows. */
export function parseOpenCodeGoUsage(json: unknown): NormalizedUsage {
  const raw = usageWindowMap(json);
  if (raw === undefined) throw invalidUsage("OpenCode Go usage response is not an object");
  const windows: UsageWindow[] = [];
  const seen = new Set<string>();
  const add = (id: string, value: unknown): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const window = parseWindow(id, value);
    if (window !== undefined) windows.push(window);
  };
  for (const id of KNOWN_WINDOWS) add(id, raw[id]);
  for (const [id, value] of Object.entries(raw)) add(id, value);
  if (windows.length === 0) throw invalidUsage("OpenCode Go usage response has no usable windows");
  return { windows };
}

export async function fetchOpenCodeGoUsage(context: UsageFetchContext): Promise<NormalizedUsage> {
  const url = openCodeGoUsageUrl(context.provider.baseUrl);
  const json = await fetchUsageJson(context.target, url, context.timeoutMs);
  return parseOpenCodeGoUsage(json);
}
