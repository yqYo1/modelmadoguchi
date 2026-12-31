import type { IRUsage } from "../../ir/types";
import { mergeUsage } from "../../ir/usage";
import { getNumber, getRecord } from "../../util/json";

function sumDefined(values: readonly (number | undefined)[]): number | undefined {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === undefined) continue;
    total += value;
    seen = true;
  }
  return seen ? total : undefined;
}

/**
 * Anthropic `input_tokens` excludes cache tokens; total input is the sum of
 * `input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens`.
 */
export function parseAnthropicUsage(
  record: Record<string, unknown> | undefined,
): IRUsage | undefined {
  if (record === undefined) return undefined;
  const usage: IRUsage = {};
  const cacheCreation = getNumber(record, "cache_creation_input_tokens");
  const cacheRead = getNumber(record, "cache_read_input_tokens");
  const input = sumDefined([getNumber(record, "input_tokens"), cacheCreation, cacheRead]);
  if (input !== undefined) usage.inputTokens = input;
  const output = getNumber(record, "output_tokens");
  if (output !== undefined) usage.outputTokens = output;
  if (cacheRead !== undefined) usage.cachedInputTokens = cacheRead;
  if (cacheCreation !== undefined) usage.cacheWriteTokens = cacheCreation;
  const details = getRecord(record, "output_tokens_details");
  if (details !== undefined) {
    const thinking = getNumber(details, "thinking_tokens");
    if (thinking !== undefined) usage.reasoningTokens = thinking;
  }
  if (Object.keys(usage).length === 0) return undefined;
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    usage.totalTokens = usage.inputTokens + usage.outputTokens;
  }
  return usage;
}

/**
 * Merge a cumulative usage update and recompute the total from the merged
 * input/output counts (Anthropic does not report a total itself).
 */
export function applyAnthropicUsage(
  base: IRUsage | undefined,
  patch: IRUsage | undefined,
): IRUsage | undefined {
  const adjusted = adjustPartialInput(base, patch);
  const merged = mergeUsage(base, adjusted);
  if (merged === undefined) return undefined;
  if (merged.inputTokens !== undefined && merged.outputTokens !== undefined) {
    return { ...merged, totalTokens: merged.inputTokens + merged.outputTokens };
  }
  return merged;
}

/**
 * `input_tokens` excludes cache tokens. If a cumulative `message_delta` reports
 * `input_tokens` without repeating the cache fields, re-add the cached counts
 * known from earlier events.
 */
function adjustPartialInput(
  base: IRUsage | undefined,
  patch: IRUsage | undefined,
): IRUsage | undefined {
  if (patch === undefined || base === undefined) return patch;
  if (patch.inputTokens === undefined) return patch;
  if (patch.cachedInputTokens !== undefined || patch.cacheWriteTokens !== undefined) return patch;
  const cached = base.cachedInputTokens ?? 0;
  const cacheWrite = base.cacheWriteTokens ?? 0;
  if (cached === 0 && cacheWrite === 0) return patch;
  return { ...patch, inputTokens: patch.inputTokens + cached + cacheWrite };
}
