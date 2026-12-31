import type { IRUsage } from "../../ir/types";
import { mergeUsage, withTotal } from "../../ir/usage";
import { getNumber } from "../../util/json";

function sumOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

/**
 * Gemini `candidatesTokenCount` excludes thoughts while `totalTokenCount`
 * includes them, so output tokens are candidates + thoughts.
 */
export function parseGoogleUsage(record: Record<string, unknown> | undefined): IRUsage | undefined {
  if (record === undefined) return undefined;
  const usage: IRUsage = {};
  const prompt = getNumber(record, "promptTokenCount");
  if (prompt !== undefined) usage.inputTokens = prompt;
  const thoughts = getNumber(record, "thoughtsTokenCount");
  const candidates = getNumber(record, "candidatesTokenCount");
  const output = sumOptional(candidates, thoughts);
  if (output !== undefined) usage.outputTokens = output;
  const total = getNumber(record, "totalTokenCount");
  if (total !== undefined) usage.totalTokens = total;
  const cached = getNumber(record, "cachedContentTokenCount");
  if (cached !== undefined) usage.cachedInputTokens = cached;
  if (thoughts !== undefined) usage.reasoningTokens = thoughts;
  if (Object.keys(usage).length === 0) return undefined;
  return withTotal(usage);
}

/** Merge the latest `usageMetadata` update (later chunks win) and keep totals sane. */
export function applyGoogleUsage(
  base: IRUsage | undefined,
  patch: IRUsage | undefined,
): IRUsage | undefined {
  const merged = mergeUsage(base, patch);
  if (merged === undefined) return undefined;
  if (
    patch?.totalTokens === undefined &&
    merged.inputTokens !== undefined &&
    merged.outputTokens !== undefined
  ) {
    return { ...merged, totalTokens: merged.inputTokens + merged.outputTokens };
  }
  return merged;
}
