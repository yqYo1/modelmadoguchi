import { getAdapter } from "../adapters/registry";
import type { UpstreamAdapter, UpstreamModelsPage, UpstreamRequest } from "../adapters/types";
import {
  type Config,
  DEFAULT_DISCOVERY_CONFIG,
  type DiscoveryConfig,
  type ProviderConfig,
} from "../config/schema";
import type { Logger } from "../server/log";
import { readUpstreamJson, sendUpstream } from "../server/upstream";
import { ModelCatalog } from "./catalog";
import { createResolvedTarget } from "./resolve";
import type { ResolvedTarget } from "./types";

const MAX_MODEL_PAGES = 50;
const NEVER_ABORT = new AbortController().signal;

export interface ModelDiscoveryOptions {
  config: Config;
  env: Readonly<Record<string, string | undefined>>;
  now: () => number;
  logger: Logger;
  catalog?: ModelCatalog;
}

interface ProviderModelLister {
  adapter: UpstreamAdapter;
  build(target: ResolvedTarget, pageToken?: string): UpstreamRequest;
  parse(json: unknown): UpstreamModelsPage;
}

interface CacheEntry {
  models: string[];
  expiresAt: number;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "number" || typeof error === "boolean") return String(error);
  return "unknown error";
}

function modelListerFor(provider: ProviderConfig): ProviderModelLister | undefined {
  const adapter = getAdapter(provider.kind);
  const build = adapter.buildModelsRequest;
  const parse = adapter.parseModelsResponse;
  if (build === undefined || parse === undefined) return undefined;
  return {
    adapter,
    build: (target, pageToken) => build(target, pageToken),
    parse: (json) => parse(json),
  };
}

function hasApiKey(
  provider: ProviderConfig,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (provider.apiKeyEnv === undefined) return true;
  const value = env[provider.apiKeyEnv];
  return value !== undefined && value.length > 0;
}

async function fetchModelsPage(
  lister: ProviderModelLister,
  target: ResolvedTarget,
  pageToken: string | undefined,
  timeoutMs: number,
): Promise<UpstreamModelsPage> {
  const request = lister.build(target, pageToken);
  const handle = await sendUpstream(lister.adapter, target, request, {
    signal: NEVER_ABORT,
    timeoutMs,
  });
  const json = await readUpstreamJson(handle, target);
  return lister.parse(json);
}

async function fetchProviderModels(
  lister: ProviderModelLister,
  target: ResolvedTarget,
  timeoutMs: number,
): Promise<string[]> {
  const models: string[] = [];
  const seen = new Set<string>();
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    const result = await fetchModelsPage(lister, target, pageToken, timeoutMs);
    for (const model of result.models) {
      const trimmed = model.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      models.push(trimmed);
    }
    const next = result.nextPageToken;
    if (next === undefined || next.length === 0 || seenPageTokens.has(next)) break;
    seenPageTokens.add(next);
    pageToken = next;
  }
  return models;
}

/**
 * Discovers upstream model ids from each provider's model list endpoint and
 * exposes them as `provider/model` ids. Results are optionally cached per
 * provider; failures degrade to the previously cached list (or an empty list).
 */
export class ModelDiscovery {
  private readonly config: Config;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly catalog: ModelCatalog;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<string[]>>();

  constructor(options: ModelDiscoveryOptions) {
    this.config = options.config;
    this.env = options.env;
    this.now = options.now;
    this.logger = options.logger;
    this.catalog = options.catalog ?? new ModelCatalog(options);
  }

  async list(): Promise<string[]> {
    const settings = this.settings();
    if (!settings.enabled) return [];
    const providers = Object.values(this.config.providers);
    const lists = await Promise.all(
      providers.map((provider) =>
        provider.kind === "auto"
          ? this.catalogProviderModels(provider)
          : this.providerModels(provider, settings),
      ),
    );
    return lists.flat();
  }

  private async catalogProviderModels(provider: ProviderConfig): Promise<string[]> {
    if (provider.discoverModels === false) return [];
    if (!hasApiKey(provider, this.env)) return [];
    const ids = await this.catalog.listIds(provider);
    return ids.map((id) => `${provider.name}/${id}`);
  }

  private settings(): DiscoveryConfig {
    return this.config.discovery ?? DEFAULT_DISCOVERY_CONFIG;
  }

  private async providerModels(
    provider: ProviderConfig,
    settings: DiscoveryConfig,
  ): Promise<string[]> {
    if (provider.discoverModels === false) return [];
    if (!hasApiKey(provider, this.env)) return [];
    const cached = this.cachedModels(provider.name, settings);
    if (cached !== undefined) return cached;
    const pending = this.inflight.get(provider.name);
    if (pending !== undefined) return pending;
    const promise = this.fetchAndCache(provider, settings).finally(() => {
      this.inflight.delete(provider.name);
    });
    this.inflight.set(provider.name, promise);
    return promise;
  }

  private cachedModels(providerName: string, settings: DiscoveryConfig): string[] | undefined {
    if (settings.ttlSeconds <= 0) return undefined;
    const entry = this.cache.get(providerName);
    if (entry === undefined || entry.expiresAt <= this.now()) return undefined;
    return entry.models;
  }

  private storeCache(providerName: string, models: string[], settings: DiscoveryConfig): void {
    if (settings.ttlSeconds <= 0) return;
    this.cache.set(providerName, {
      models,
      expiresAt: this.now() + settings.ttlSeconds * 1000,
    });
  }

  private async fetchAndCache(
    provider: ProviderConfig,
    settings: DiscoveryConfig,
  ): Promise<string[]> {
    const lister = modelListerFor(provider);
    if (lister === undefined) return [];
    try {
      const target = createResolvedTarget(
        { providerName: provider.name, provider, model: "" },
        this.env,
      );
      const upstreamModels = await fetchProviderModels(lister, target, settings.timeoutMs);
      const models = upstreamModels.map((model) => `${provider.name}/${model}`);
      this.storeCache(provider.name, models, settings);
      return models;
    } catch (error) {
      this.logger.warn(
        `Failed to fetch models from provider "${provider.name}": ${errorMessage(error)}`,
      );
      const models = this.cache.get(provider.name)?.models ?? [];
      this.storeCache(provider.name, models, settings);
      return models;
    }
  }
}
