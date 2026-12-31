import type { IRUsage } from "./types";

const USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cachedInputTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

/** Merge cumulative usage updates; defined fields in `patch` win. */
export function mergeUsage(
  base: IRUsage | undefined,
  patch: IRUsage | undefined,
): IRUsage | undefined {
  if (base === undefined) return patch;
  if (patch === undefined) return base;
  const merged: IRUsage = {};
  for (const key of USAGE_KEYS) {
    const value = patch[key] ?? base[key];
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** Fill `totalTokens` from input + output when the provider omitted it. */
export function withTotal(usage: IRUsage | undefined): IRUsage | undefined {
  if (usage === undefined) return undefined;
  if (usage.totalTokens !== undefined) return usage;
  if (usage.inputTokens === undefined || usage.outputTokens === undefined) return usage;
  return { ...usage, totalTokens: usage.inputTokens + usage.outputTokens };
}
