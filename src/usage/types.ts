import type { ProviderConfig, ProviderKind, UsageSourceId } from "../config/schema";
import type { ResolvedTarget } from "../routing/types";

export type { UsageSourceId };

export const USAGE_RANGES = ["7d", "30d", "90d"] as const;

export type UsageRange = (typeof USAGE_RANGES)[number];

export const DEFAULT_USAGE_RANGE: UsageRange = "30d";

export interface UsageWindow {
  id: string;
  label: string;
  percent: number;
  status: string;
  resets_at: string | null;
}

export interface UsageTotals {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_5m_tokens: number;
  cache_write_1h_tokens: number;
  cost_micro_cents: number;
  cost_usd: number;
}

export interface UsageModelTotals extends UsageTotals {
  provider: string;
  model: string;
}

export interface UsageBalance {
  currency: string;
  total_balance?: number;
  granted_balance?: number;
  topped_up_balance?: number;
  available_balance?: number;
  voucher_balance?: number;
  cash_balance?: number;
}

export interface UsageSpend {
  currency: "USD";
  usage?: number;
  usage_daily?: number;
  usage_weekly?: number;
  usage_monthly?: number;
  byok_usage?: number;
  byok_usage_daily?: number;
  byok_usage_weekly?: number;
  byok_usage_monthly?: number;
  limit?: number | null;
  limit_remaining?: number | null;
  limit_reset?: string | null;
}

export interface UsageCredits {
  currency: "USD";
  total_credits: number;
  total_usage: number;
  grant_credits?: number;
  grant_usage?: number;
}

export interface NormalizedUsage {
  windows?: UsageWindow[];
  range?: UsageRange;
  totals?: UsageTotals;
  by_model?: UsageModelTotals[];
  spend?: UsageSpend;
  credits?: UsageCredits;
  is_available?: boolean;
  balances?: UsageBalance[];
}

export interface ProviderUsageOk {
  provider: string;
  kind: ProviderKind;
  source: UsageSourceId;
  status: "ok";
  fetched_at: string;
  usage: NormalizedUsage;
}

export interface ProviderUsageError {
  provider: string;
  kind: ProviderKind;
  source: UsageSourceId;
  status: "error";
  fetched_at: string;
  error: {
    status: number;
    type: string;
    code: string | null;
    message: string;
  };
}

export type ProviderUsage = ProviderUsageOk | ProviderUsageError;

export interface UsageFetchContext {
  provider: ProviderConfig;
  target: ResolvedTarget;
  range: UsageRange;
  timeoutMs: number;
}
