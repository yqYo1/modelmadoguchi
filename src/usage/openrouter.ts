import { getRecord, isRecord } from "../util/json";
import { fetchUsageJson } from "./http";
import type { NormalizedUsage, UsageCredits, UsageFetchContext, UsageSpend } from "./types";
import {
  buildUsageUrl,
  invalidUsage,
  parseUrl,
  readFiniteNumber,
  readNullableNumber,
  readNullableString,
} from "./util";

const SPEND_NUMBER_FIELDS = [
  "usage",
  "usage_daily",
  "usage_weekly",
  "usage_monthly",
  "byok_usage",
  "byok_usage_daily",
  "byok_usage_weekly",
  "byok_usage_monthly",
] as const;

type SpendNumberField = (typeof SPEND_NUMBER_FIELDS)[number];

export interface OpenRouterUrls {
  key: string;
  credits: string;
}

function versionedPath(pathname: string): string {
  const path = pathname.replace(/\/+$/, "");
  if (path === "") return "/api/v1";
  if (path.endsWith("/v1")) return path;
  if (path.endsWith("/api")) return `${path}/v1`;
  return `${path}/v1`;
}

export function openRouterUrls(baseUrl: string): OpenRouterUrls {
  const url = parseUrl(baseUrl);
  if (url === undefined) throw invalidUsage(`Invalid base URL for OpenRouter usage: ${baseUrl}`);
  const basePath = versionedPath(url.pathname);
  return {
    key: buildUsageUrl(baseUrl, `${basePath}/key`),
    credits: buildUsageUrl(baseUrl, `${basePath}/credits`),
  };
}

function assignSpendNumber(
  spend: UsageSpend,
  data: Record<string, unknown>,
  field: SpendNumberField,
): boolean {
  const value = readFiniteNumber(data, field);
  if (value === undefined) return false;
  spend[field] = value;
  return true;
}

/** Parse OpenRouter `GET /key` data into spend totals and limit fields. */
export function parseOpenRouterKey(json: unknown): UsageSpend {
  if (!isRecord(json)) throw invalidUsage("OpenRouter key usage response is not an object");
  const data = getRecord(json, "data");
  if (data === undefined) throw invalidUsage("OpenRouter key usage response has no data object");
  const spend: UsageSpend = { currency: "USD" };
  let found = false;
  for (const field of SPEND_NUMBER_FIELDS) {
    if (assignSpendNumber(spend, data, field)) found = true;
  }
  const limit = readNullableNumber(data, "limit");
  if (limit !== undefined) {
    spend.limit = limit;
    found = true;
  }
  const limitRemaining = readNullableNumber(data, "limit_remaining");
  if (limitRemaining !== undefined) {
    spend.limit_remaining = limitRemaining;
    found = true;
  }
  const limitReset = readNullableString(data, "limit_reset");
  if (limitReset !== undefined) {
    spend.limit_reset = limitReset;
    found = true;
  }
  if (!found) throw invalidUsage("OpenRouter key usage response has no usage or limit fields");
  return spend;
}

/** Parse OpenRouter `GET /credits` data into total credits and usage. */
export function parseOpenRouterCredits(json: unknown): UsageCredits {
  if (!isRecord(json)) throw invalidUsage("OpenRouter credits response is not an object");
  const data = getRecord(json, "data");
  if (data === undefined) throw invalidUsage("OpenRouter credits response has no data object");
  const totalCredits = readFiniteNumber(data, "total_credits");
  const totalUsage = readFiniteNumber(data, "total_usage");
  if (totalCredits === undefined || totalUsage === undefined) {
    throw invalidUsage("OpenRouter credits response is missing total_credits or total_usage");
  }
  const credits: UsageCredits = {
    currency: "USD",
    total_credits: totalCredits,
    total_usage: totalUsage,
  };
  const grantCredits = readFiniteNumber(data, "grant_credits");
  if (grantCredits !== undefined) credits.grant_credits = grantCredits;
  const grantUsage = readFiniteNumber(data, "grant_usage");
  if (grantUsage !== undefined) credits.grant_usage = grantUsage;
  return credits;
}

function readSettled<T>(
  result: PromiseSettledResult<unknown>,
  parse: (json: unknown) => T,
): { value?: T; error?: unknown } {
  if (result.status === "rejected") return { error: result.reason };
  try {
    return { value: parse(result.value) };
  } catch (error) {
    return { error };
  }
}

export async function fetchOpenRouterUsage(context: UsageFetchContext): Promise<NormalizedUsage> {
  const urls = openRouterUrls(context.provider.baseUrl);
  const [keyResult, creditsResult] = await Promise.allSettled([
    fetchUsageJson(context.target, urls.key, context.timeoutMs),
    fetchUsageJson(context.target, urls.credits, context.timeoutMs),
  ]);
  const usage: NormalizedUsage = {};
  const key = readSettled(keyResult, parseOpenRouterKey);
  if (key.value !== undefined) usage.spend = key.value;
  const credits = readSettled(creditsResult, parseOpenRouterCredits);
  if (credits.value !== undefined) usage.credits = credits.value;
  if (usage.spend === undefined && usage.credits === undefined) {
    throw key.error ?? credits.error ?? invalidUsage("OpenRouter usage request failed");
  }
  return usage;
}
