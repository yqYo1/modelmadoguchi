import { badRequest } from "../errors";
import {
  DEFAULT_USAGE_RANGE,
  type ProviderUsage,
  USAGE_RANGES,
  type UsageRange,
} from "../usage/types";

function isUsageRange(value: string): value is UsageRange {
  return USAGE_RANGES.some((range) => range === value);
}

/** Parse the optional downstream `range` query for usage export sources. */
export function parseUsageRange(raw: string | undefined): UsageRange {
  const value = raw === undefined ? "" : raw.trim();
  if (value.length === 0) return DEFAULT_USAGE_RANGE;
  if (isUsageRange(value)) return value;
  throw badRequest(
    `Invalid usage range '${value}'. Expected one of: ${USAGE_RANGES.join(", ")}.`,
    "invalid_range",
  );
}

export interface UsageResponseBody {
  object: "usage";
  generated_at: string;
  data: ProviderUsage[];
}

export function formatUsageResponse(
  entries: readonly ProviderUsage[],
  nowMs: number,
): UsageResponseBody {
  return {
    object: "usage",
    generated_at: new Date(nowMs).toISOString(),
    data: [...entries],
  };
}
