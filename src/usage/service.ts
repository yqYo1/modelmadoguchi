import type { Config, ProviderConfig, UsageConfig } from "../config/schema";
import { DEFAULT_USAGE_CONFIG } from "../config/schema";
import { toGatewayError } from "../errors";
import { createResolvedTarget } from "../routing/resolve";
import type { Logger } from "../server/log";
import { detectUsageSource, fetchSourceUsage } from "./sources";
import type { ProviderUsage, ProviderUsageOk, UsageRange } from "./types";

export interface UsageServiceOptions {
  config: Config;
  env: Readonly<Record<string, string | undefined>>;
  now: () => number;
  logger: Logger;
}

interface CacheEntry {
  entry: ProviderUsageOk;
  fetchedAtMs: number;
}

/**
 * Aggregates upstream usage for every provider that has a usage source.
 * Successful per-provider results are optionally cached; failures are returned
 * as per-provider error entries and never cached.
 */
export class UsageService {
  private readonly config: Config;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: UsageServiceOptions) {
    this.config = options.config;
    this.env = options.env;
    this.now = options.now;
    this.logger = options.logger;
  }

  async fetchAll(range: UsageRange): Promise<ProviderUsage[]> {
    const settings = this.config.usage ?? DEFAULT_USAGE_CONFIG;
    const providers = Object.values(this.config.providers);
    const results = await Promise.all(
      providers.map((provider) => this.fetchProvider(provider, range, settings)),
    );
    const entries: ProviderUsage[] = [];
    for (const result of results) {
      if (result !== undefined) entries.push(result);
    }
    return entries;
  }

  private cachedEntry(cacheKey: string, settings: UsageConfig): ProviderUsageOk | undefined {
    if (settings.ttlSeconds <= 0) return undefined;
    const cached = this.cache.get(cacheKey);
    if (cached === undefined) return undefined;
    if (this.now() - cached.fetchedAtMs >= settings.ttlSeconds * 1000) return undefined;
    return cached.entry;
  }

  private async fetchProvider(
    provider: ProviderConfig,
    range: UsageRange,
    settings: UsageConfig,
  ): Promise<ProviderUsage | undefined> {
    const source = detectUsageSource(provider);
    if (source === undefined) return undefined;
    const cacheKey = `${provider.name}\u0000${range}`;
    const cached = this.cachedEntry(cacheKey, settings);
    if (cached !== undefined) return cached;
    try {
      const target = createResolvedTarget(
        { providerName: provider.name, provider, model: "" },
        this.env,
      );
      const usage = await fetchSourceUsage(source, {
        provider,
        target,
        range,
        timeoutMs: settings.timeoutMs,
      });
      const fetchedAtMs = this.now();
      const entry: ProviderUsageOk = {
        provider: provider.name,
        kind: provider.kind,
        source,
        status: "ok",
        fetched_at: new Date(fetchedAtMs).toISOString(),
        usage,
      };
      if (settings.ttlSeconds > 0) this.cache.set(cacheKey, { entry, fetchedAtMs });
      return entry;
    } catch (error) {
      const gatewayError = toGatewayError(error);
      const fetchedAt = new Date(this.now()).toISOString();
      this.logger.warn(
        `Failed to fetch usage from provider "${provider.name}": ${gatewayError.message}`,
      );
      return {
        provider: provider.name,
        kind: provider.kind,
        source,
        status: "error",
        fetched_at: fetchedAt,
        error: {
          status: gatewayError.status,
          type: gatewayError.type,
          code: gatewayError.code,
          message: gatewayError.message,
        },
      };
    }
  }
}
