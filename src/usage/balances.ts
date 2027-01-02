import { getArray, getBoolean, getRecord, getString, isRecord } from "../util/json";
import { fetchUsageJson } from "./http";
import type { NormalizedUsage, UsageBalance, UsageFetchContext } from "./types";
import { buildUsageUrl, invalidUsage, parseUrl, readFiniteNumber, stripPathSuffixes } from "./util";

const DEEPSEEK_SUFFIXES = ["/v1", "/beta", "/anthropic"] as const;

const MOONSHOT_SUFFIXES = ["/v1", "/anthropic"] as const;

export function deepSeekBalanceUrl(baseUrl: string): string {
  const url = parseUrl(baseUrl);
  if (url === undefined) throw invalidUsage(`Invalid base URL for DeepSeek usage: ${baseUrl}`);
  const path = stripPathSuffixes(url.pathname, DEEPSEEK_SUFFIXES);
  return buildUsageUrl(baseUrl, `${path}/user/balance`);
}

function parseDeepSeekBalanceEntry(entry: unknown): UsageBalance | undefined {
  if (!isRecord(entry)) return undefined;
  const currency = getString(entry, "currency")?.trim();
  if (currency === undefined || currency.length === 0) return undefined;
  const balance: UsageBalance = { currency };
  const total = readFiniteNumber(entry, "total_balance");
  if (total !== undefined) balance.total_balance = total;
  const granted = readFiniteNumber(entry, "granted_balance");
  if (granted !== undefined) balance.granted_balance = granted;
  const toppedUp = readFiniteNumber(entry, "topped_up_balance");
  if (toppedUp !== undefined) balance.topped_up_balance = toppedUp;
  return balance;
}

/** Parse a DeepSeek `/user/balance` payload into normalized balances. */
export function parseDeepSeekBalance(json: unknown): NormalizedUsage {
  if (!isRecord(json)) throw invalidUsage("DeepSeek balance response is not an object");
  const rawBalances = getArray(json, "balance_infos");
  if (rawBalances === undefined) {
    throw invalidUsage("DeepSeek balance response has no balance_infos array");
  }
  const balances: UsageBalance[] = [];
  for (const entry of rawBalances) {
    const balance = parseDeepSeekBalanceEntry(entry);
    if (balance !== undefined) balances.push(balance);
  }
  if (rawBalances.length > 0 && balances.length === 0) {
    throw invalidUsage("DeepSeek balance response has no usable balance entries");
  }
  const usage: NormalizedUsage = { balances };
  const available = getBoolean(json, "is_available");
  if (available !== undefined) usage.is_available = available;
  return usage;
}

export async function fetchDeepSeekUsage(context: UsageFetchContext): Promise<NormalizedUsage> {
  const url = deepSeekBalanceUrl(context.provider.baseUrl);
  const json = await fetchUsageJson(context.target, url, context.timeoutMs);
  return parseDeepSeekBalance(json);
}

export function moonshotBalanceUrl(baseUrl: string): string {
  const url = parseUrl(baseUrl);
  if (url === undefined) throw invalidUsage(`Invalid base URL for Moonshot usage: ${baseUrl}`);
  const path = stripPathSuffixes(url.pathname, MOONSHOT_SUFFIXES);
  return buildUsageUrl(baseUrl, `${path}/v1/users/me/balance`);
}

/** Parse a Moonshot `/v1/users/me/balance` payload into a normalized balance. */
export function parseMoonshotBalance(json: unknown): NormalizedUsage {
  if (!isRecord(json)) throw invalidUsage("Moonshot balance response is not an object");
  const code = readFiniteNumber(json, "code");
  if (code !== undefined && code !== 0) {
    throw invalidUsage("Moonshot balance request failed");
  }
  if (getBoolean(json, "status") === false) {
    throw invalidUsage("Moonshot balance request failed");
  }
  const data = getRecord(json, "data");
  if (data === undefined) throw invalidUsage("Moonshot balance response has no data object");
  const balance: UsageBalance = { currency: "USD" };
  const available = readFiniteNumber(data, "available_balance");
  if (available !== undefined) balance.available_balance = available;
  const voucher = readFiniteNumber(data, "voucher_balance");
  if (voucher !== undefined) balance.voucher_balance = voucher;
  const cash = readFiniteNumber(data, "cash_balance");
  if (cash !== undefined) balance.cash_balance = cash;
  if (
    balance.available_balance === undefined &&
    balance.voucher_balance === undefined &&
    balance.cash_balance === undefined
  ) {
    throw invalidUsage("Moonshot balance response has no usable balance fields");
  }
  return { balances: [balance] };
}

export async function fetchMoonshotUsage(context: UsageFetchContext): Promise<NormalizedUsage> {
  const url = moonshotBalanceUrl(context.provider.baseUrl);
  const json = await fetchUsageJson(context.target, url, context.timeoutMs);
  return parseMoonshotBalance(json);
}
