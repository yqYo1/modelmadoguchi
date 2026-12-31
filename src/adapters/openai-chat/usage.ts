import type { IRUsage } from "../../ir/types";
import { withTotal } from "../../ir/usage";
import { getNumber, getRecord, isRecord } from "../../util/json";

function setNumber(target: IRUsage, key: keyof IRUsage, value: number | undefined): void {
  if (value !== undefined) target[key] = value;
}

/** Map OpenAI Chat `usage` (`prompt_tokens`, `completion_tokens`, details, ...) to IR usage. */
export function parseChatUsage(value: unknown): IRUsage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: IRUsage = {};
  setNumber(usage, "inputTokens", getNumber(value, "prompt_tokens"));
  setNumber(usage, "outputTokens", getNumber(value, "completion_tokens"));
  setNumber(usage, "totalTokens", getNumber(value, "total_tokens"));
  const promptDetails = getRecord(value, "prompt_tokens_details");
  if (promptDetails !== undefined) {
    setNumber(usage, "cachedInputTokens", getNumber(promptDetails, "cached_tokens"));
    setNumber(usage, "cacheWriteTokens", getNumber(promptDetails, "cache_write_tokens"));
  }
  const completionDetails = getRecord(value, "completion_tokens_details");
  if (completionDetails !== undefined) {
    setNumber(usage, "reasoningTokens", getNumber(completionDetails, "reasoning_tokens"));
  }
  if (Object.keys(usage).length === 0) return undefined;
  return withTotal(usage);
}
