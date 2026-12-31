import type { IRUsage } from "../../ir/types";
import { withTotal } from "../../ir/usage";
import { getNumber, getRecord, isRecord } from "../../util/json";

function setNumber(target: IRUsage, key: keyof IRUsage, value: number | undefined): void {
  if (value !== undefined) target[key] = value;
}

/** Map OpenAI Responses `usage` (`input_tokens`, `output_tokens`, details, ...) to IR usage. */
export function parseResponsesUsage(value: unknown): IRUsage | undefined {
  if (!isRecord(value)) return undefined;
  const usage: IRUsage = {};
  setNumber(usage, "inputTokens", getNumber(value, "input_tokens"));
  setNumber(usage, "outputTokens", getNumber(value, "output_tokens"));
  setNumber(usage, "totalTokens", getNumber(value, "total_tokens"));
  const inputDetails = getRecord(value, "input_tokens_details");
  if (inputDetails !== undefined) {
    setNumber(usage, "cachedInputTokens", getNumber(inputDetails, "cached_tokens"));
    setNumber(usage, "cacheWriteTokens", getNumber(inputDetails, "cache_write_tokens"));
  }
  const outputDetails = getRecord(value, "output_tokens_details");
  if (outputDetails !== undefined) {
    setNumber(usage, "reasoningTokens", getNumber(outputDetails, "reasoning_tokens"));
  }
  if (Object.keys(usage).length === 0) return undefined;
  return withTotal(usage);
}
