import { GatewayError } from "../errors";

/** Build a gateway error for a malformed upstream usage payload. */
export function invalidUsage(message: string): GatewayError {
  return new GatewayError({
    status: 502,
    message,
    type: "server_error",
    code: "upstream_invalid_response",
  });
}

export function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

export function isHost(host: string, domain: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === domain || normalized.endsWith(`.${domain}`);
}

export function isOpenCodeHost(host: string): boolean {
  return isHost(host, "opencode.ai");
}

/** Remove known trailing path segments repeatedly, e.g. /v1 then /anthropic. */
export function stripPathSuffixes(path: string, suffixes: readonly string[]): string {
  let current = path.replace(/\/+$/, "");
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of suffixes) {
      if (current.endsWith(suffix)) {
        current = current.slice(0, -suffix.length);
        changed = true;
        break;
      }
    }
  }
  return current;
}

/** Build a URL from a base URL, an absolute path, and optional query params. */
export function buildUsageUrl(
  baseUrl: string,
  path: string,
  query?: Readonly<Record<string, string>>,
): string {
  const url = new URL(baseUrl);
  url.pathname = path;
  url.search = "";
  url.hash = "";
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  }
  return url.toString();
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function readFiniteNumber(record: Record<string, unknown>, key: string): number | undefined {
  return finiteNumber(record[key]);
}

export function readNullableNumber(
  record: Record<string, unknown>,
  key: string,
): number | null | undefined {
  const value = record[key];
  if (value === null) return null;
  return finiteNumber(value);
}

export function readNullableString(
  record: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = record[key];
  if (value === null) return null;
  if (typeof value === "string") return value;
  return undefined;
}

function isoFromMilliseconds(milliseconds: number): string | null {
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Normalize an upstream reset instant (ISO string, unix seconds or milliseconds). */
export function normalizeReset(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    const milliseconds = value < 1e11 ? value * 1000 : value;
    return isoFromMilliseconds(milliseconds);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return isoFromMilliseconds(parsed);
  }
  return null;
}

export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
