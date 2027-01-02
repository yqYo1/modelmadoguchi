import { parseCsvTable } from "./csv";
import { fetchUsageText } from "./http";
import type {
  NormalizedUsage,
  UsageFetchContext,
  UsageModelTotals,
  UsageRange,
  UsageTotals,
} from "./types";
import {
  buildUsageUrl,
  compareStrings,
  invalidUsage,
  isOpenCodeHost,
  parseUrl,
  stripPathSuffixes,
} from "./util";

const CONSOLE_SUFFIXES = ["/v1", "/v2"] as const;

const MICRO_CENTS_PER_USD = 100_000_000;

interface ExportColumns {
  provider: number;
  model: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  cost_micro_cents: number;
}

export function openCodeConsoleUsageUrl(baseUrl: string, range: UsageRange): string {
  const url = parseUrl(baseUrl);
  if (url === undefined) {
    throw invalidUsage(`Invalid base URL for OpenCode Console usage: ${baseUrl}`);
  }
  return buildUsageUrl(baseUrl, `${openCodeConsolePath(url)}/v2/usage/export`, { range });
}

function openCodeConsolePath(url: URL): string {
  const path = stripPathSuffixes(url.pathname, CONSOLE_SUFFIXES);
  if (path.endsWith("/console")) return `${path}/api`;
  if (
    isOpenCodeHost(url.hostname) &&
    (path === "/inference" ||
      path.startsWith("/inference/") ||
      path === "/zen" ||
      path.startsWith("/zen/"))
  ) {
    return "/console/api";
  }
  return path;
}

function readColumns(header: readonly string[]): ExportColumns | undefined {
  const columns: ExportColumns = {
    provider: header.indexOf("provider"),
    model: header.indexOf("model"),
    requests: header.indexOf("requests"),
    input_tokens: header.indexOf("input_tokens"),
    output_tokens: header.indexOf("output_tokens"),
    cache_read_tokens: header.indexOf("cache_read_tokens"),
    cache_write_5m_tokens: header.indexOf("cache_write_5m_tokens"),
    cache_write_1h_tokens: header.indexOf("cache_write_1h_tokens"),
    cost_micro_cents: header.indexOf("cost_micro_cents"),
  };
  return Object.values(columns).some((index) => index < 0) ? undefined : columns;
}

function requireNumber(cell: string | undefined, label: string): number {
  const trimmed = (cell ?? "").trim();
  if (trimmed.length === 0) {
    throw invalidUsage(`OpenCode Console usage export is missing ${label}`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw invalidUsage(`OpenCode Console usage export has an invalid ${label} value`);
  }
  return value;
}

function emptyTotals(): UsageTotals {
  return {
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_5m_tokens: 0,
    cache_write_1h_tokens: 0,
    cost_micro_cents: 0,
    cost_usd: 0,
  };
}

function addTotals(target: UsageTotals, source: UsageTotals): void {
  target.requests += source.requests;
  target.input_tokens += source.input_tokens;
  target.output_tokens += source.output_tokens;
  target.cache_read_tokens += source.cache_read_tokens;
  target.cache_write_5m_tokens += source.cache_write_5m_tokens;
  target.cache_write_1h_tokens += source.cache_write_1h_tokens;
  target.cost_micro_cents += source.cost_micro_cents;
}

function rowTotals(row: readonly string[], columns: ExportColumns): UsageTotals {
  return {
    requests: requireNumber(row[columns.requests], "requests"),
    input_tokens: requireNumber(row[columns.input_tokens], "input_tokens"),
    output_tokens: requireNumber(row[columns.output_tokens], "output_tokens"),
    cache_read_tokens: requireNumber(row[columns.cache_read_tokens], "cache_read_tokens"),
    cache_write_5m_tokens: requireNumber(
      row[columns.cache_write_5m_tokens],
      "cache_write_5m_tokens",
    ),
    cache_write_1h_tokens: requireNumber(
      row[columns.cache_write_1h_tokens],
      "cache_write_1h_tokens",
    ),
    cost_micro_cents: requireNumber(row[columns.cost_micro_cents], "cost_micro_cents"),
    cost_usd: 0,
  };
}

function finalizeCosts(usage: UsageTotals): void {
  usage.cost_usd = usage.cost_micro_cents / MICRO_CENTS_PER_USD;
}

/** Aggregate an OpenCode Console usage export CSV into totals and per-model rows. */
export function parseOpenCodeConsoleUsage(text: string, range: UsageRange): NormalizedUsage {
  const table = parseCsvTable(text);
  if (table === undefined) throw invalidUsage("OpenCode Console usage export is empty");
  const columns = readColumns(table.header);
  if (columns === undefined) {
    throw invalidUsage("OpenCode Console usage export is missing required columns");
  }
  const totals = emptyTotals();
  const groups = new Map<string, UsageModelTotals>();
  for (const row of table.rows) {
    if (row.length < table.header.length) {
      throw invalidUsage("OpenCode Console usage export row has too few columns");
    }
    const provider = (row[columns.provider] ?? "").trim();
    const model = (row[columns.model] ?? "").trim();
    if (provider.length === 0 || model.length === 0) {
      throw invalidUsage("OpenCode Console usage export row is missing provider or model");
    }
    const current = rowTotals(row, columns);
    addTotals(totals, current);
    const key = `${provider}\u0000${model}`;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { provider, model, ...current });
    } else {
      addTotals(existing, current);
    }
  }
  finalizeCosts(totals);
  const byModel = [...groups.values()].sort(
    (a, b) => compareStrings(a.provider, b.provider) || compareStrings(a.model, b.model),
  );
  for (const group of byModel) finalizeCosts(group);
  return { range, totals, by_model: byModel };
}

export async function fetchOpenCodeConsoleUsage(
  context: UsageFetchContext,
): Promise<NormalizedUsage> {
  const url = openCodeConsoleUsageUrl(context.provider.baseUrl, context.range);
  const text = await fetchUsageText(context.target, url, context.timeoutMs);
  return parseOpenCodeConsoleUsage(text, context.range);
}
