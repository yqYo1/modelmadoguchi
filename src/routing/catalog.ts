import { openAIChatAdapter } from "../adapters/openai-chat";
import { buildOpenAIModelsRequest } from "../adapters/openai-chat/models";
import {
  type Config,
  DEFAULT_DISCOVERY_CONFIG,
  type DiscoveryConfig,
  type ProviderConfig,
  type WireProviderKind,
} from "../config/schema";
import { GatewayError } from "../errors";
import type { Logger } from "../server/log";
import { readUpstreamJson, sendUpstream } from "../server/upstream";
import { getArray, getBoolean, getRecord, getString, isRecord } from "../util/json";
import { createResolvedTarget } from "./resolve";

const MAX_CATALOG_PAGES = 50;
const NEVER_ABORT = new AbortController().signal;

/**
 * How long routing may reuse a fetched catalog when `[discovery] ttl_seconds`
 * is 0. A lookup miss always forces a refresh, so new models appear
 * immediately; removals and format changes are picked up within this window.
 */
export const ROUTING_CATALOG_TTL_MS = 60_000;

const MISS_REFRESH_GUARD_MS = 5_000;
const FAILURE_RETRY_GUARD_MS = 5_000;

export type CatalogOperation = "chat" | "embeddings";

export interface CatalogProtocol {
  baseUrl: string;
}

export interface CatalogModel {
  id: string;
  type?: string;
  recommendedApi?: string;
  protocols: Readonly<Record<string, CatalogProtocol>>;
}

export interface NativeRoute {
  protocol: string;
  kind: WireProviderKind;
  baseUrl: string;
}

const CHAT_PROTOCOL_KINDS: Readonly<Record<string, WireProviderKind>> = {
  "chat-completions": "openai-chat",
  responses: "openai-responses",
  messages: "anthropic",
  "generate-content": "google",
};

const CHAT_PROTOCOL_PRIORITY: readonly string[] = [
  "chat-completions",
  "responses",
  "messages",
  "generate-content",
];

const EMBEDDING_PROTOCOL = "embeddings";

export interface ModelCatalogOptions {
  config: Config;
  env: Readonly<Record<string, string | undefined>>;
  now: () => number;
  logger: Logger;
}

interface CacheEntry {
  models: CatalogModel[];
  fetchedAt: number;
}

interface EnsureOptions {
  force: boolean;
  routing: boolean;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "number" || typeof error === "boolean") return String(error);
  return "unknown error";
}

function hasApiKey(
  provider: ProviderConfig,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (provider.apiKeyEnv === undefined) return true;
  const value = env[provider.apiKeyEnv];
  return value !== undefined && value.length > 0;
}

function catalogBaseUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

function parseProtocols(raw: unknown): Record<string, CatalogProtocol> {
  const protocols: Record<string, CatalogProtocol> = {};
  if (!isRecord(raw)) return protocols;
  for (const [protocol, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    const baseUrl = getString(value, "base_url")?.trim();
    if (baseUrl === undefined || baseUrl.length === 0) continue;
    protocols[protocol] = { baseUrl: baseUrl.replace(/\/+$/, "") };
  }
  return protocols;
}

/** Parse one entry from an OpenCode Go/Console-style model list. */
export function parseCatalogModel(raw: unknown): CatalogModel | undefined {
  if (!isRecord(raw)) return undefined;
  const id = getString(raw, "id")?.trim();
  if (id === undefined || id.length === 0) return undefined;
  const type = getString(raw, "type")?.trim();
  const recommendedApi = getString(raw, "recommended_api")?.trim();
  const model: CatalogModel = {
    id,
    protocols: parseProtocols(getRecord(raw, "api")),
  };
  if (type !== undefined && type.length > 0) model.type = type;
  if (recommendedApi !== undefined && recommendedApi.length > 0) {
    model.recommendedApi = recommendedApi;
  }
  return model;
}

/** Parse one page of an OpenAI-shaped model list with catalog metadata. */
export function parseCatalogPage(json: unknown):
  | {
      models: CatalogModel[];
      nextPageToken?: string;
    }
  | undefined {
  if (!isRecord(json)) return undefined;
  const data = getArray(json, "data");
  if (data === undefined) return undefined;
  const models: CatalogModel[] = [];
  for (const entry of data) {
    const model = parseCatalogModel(entry);
    if (model !== undefined) models.push(model);
  }
  const page: { models: CatalogModel[]; nextPageToken?: string } = { models };
  const lastId = getString(json, "last_id")?.trim();
  if (getBoolean(json, "has_more") === true && lastId !== undefined && lastId.length > 0) {
    page.nextPageToken = lastId;
  }
  return page;
}

function routeFor(
  model: CatalogModel,
  protocol: string,
  kind: WireProviderKind,
): NativeRoute | undefined {
  const entry = model.protocols[protocol];
  if (entry === undefined) return undefined;
  return { protocol, kind, baseUrl: entry.baseUrl };
}

function chatTypeAllowed(type: string | undefined): boolean {
  return type === undefined || type === "chat";
}

function embeddingTypeAllowed(type: string | undefined): boolean {
  return type === undefined || type === "embedding";
}

function selectChatRoute(model: CatalogModel): NativeRoute | undefined {
  if (!chatTypeAllowed(model.type)) return undefined;
  if (model.recommendedApi !== undefined) {
    const kind = CHAT_PROTOCOL_KINDS[model.recommendedApi];
    if (kind !== undefined) {
      const route = routeFor(model, model.recommendedApi, kind);
      if (route !== undefined) return route;
    }
  }
  for (const protocol of CHAT_PROTOCOL_PRIORITY) {
    const kind = CHAT_PROTOCOL_KINDS[protocol];
    if (kind === undefined) continue;
    const route = routeFor(model, protocol, kind);
    if (route !== undefined) return route;
  }
  return undefined;
}

/**
 * Choose the native wire format for a catalog model and operation.
 * `recommended_api` wins when ModelMadoguchi supports it; otherwise the first
 * supported native protocol in a stable priority order is used (for example
 * `interactions` falls back to `generate-content` for Gemini models).
 */
export function selectNativeRoute(
  model: CatalogModel,
  operation: CatalogOperation,
): NativeRoute | undefined {
  if (operation === "embeddings") {
    if (!embeddingTypeAllowed(model.type)) return undefined;
    return routeFor(model, EMBEDDING_PROTOCOL, "openai-chat");
  }
  return selectChatRoute(model);
}

/** Whether a catalog model can serve at least one ModelMadoguchi endpoint. */
export function isListableCatalogModel(model: CatalogModel): boolean {
  return (
    selectNativeRoute(model, "chat") !== undefined ||
    selectNativeRoute(model, "embeddings") !== undefined
  );
}

function hasProtocols(model: CatalogModel): boolean {
  return Object.keys(model.protocols).length > 0;
}

function hasCatalogAuth(provider: ProviderConfig): boolean {
  if (provider.apiKeyEnv !== undefined) return true;
  return Object.keys(provider.headers).some((key) => key.toLowerCase() === "authorization");
}

function isAuthError(error: unknown): boolean {
  return error instanceof GatewayError && (error.status === 401 || error.status === 403);
}

/**
 * Fetches and caches the native model catalog for `auto` providers. The catalog
 * is an OpenAI-shaped model list whose entries carry `api` and
 * `recommended_api` (OpenCode Go/Console format). Non-auto providers are not
 * handled here.
 */
export class ModelCatalog {
  private readonly config: Config;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<CatalogModel[]>>();
  private readonly missRefreshes = new Map<string, number>();
  private readonly failureRetryAfter = new Map<string, number>();
  private readonly authFallbackWarned = new Set<string>();

  constructor(options: ModelCatalogOptions) {
    this.config = options.config;
    this.env = options.env;
    this.now = options.now;
    this.logger = options.logger;
  }

  /** Routable model ids for GET /v1/models. Failures degrade to cached/empty ids. */
  async listIds(provider: ProviderConfig): Promise<string[]> {
    if (provider.kind !== "auto") return [];
    if (!hasApiKey(provider, this.env)) return [];
    try {
      const models = await this.ensureModels(provider, {
        force: this.settings().ttlSeconds <= 0,
        routing: false,
      });
      return models.filter(isListableCatalogModel).map((model) => model.id);
    } catch {
      return [];
    }
  }

  /**
   * Look up a model's native protocol metadata. A miss forces one refresh so
   * newly added upstream models are routable without a restart or config edit.
   */
  async lookup(provider: ProviderConfig, modelId: string): Promise<CatalogModel | undefined> {
    if (provider.kind !== "auto") return undefined;
    const routingTtlMs = Math.max(this.settings().ttlSeconds * 1000, ROUTING_CATALOG_TTL_MS);
    const before = this.cache.get(provider.name);
    const cacheFresh = before !== undefined && this.now() - before.fetchedAt < routingTtlMs;
    const models = await this.ensureModels(provider, { force: false, routing: true });
    const found = models.find((model) => model.id === modelId);
    if (found !== undefined && hasProtocols(found)) return found;
    if (!cacheFresh) return found;
    const lastMiss = this.missRefreshes.get(provider.name);
    if (lastMiss !== undefined && this.now() - lastMiss < MISS_REFRESH_GUARD_MS) return found;
    this.missRefreshes.set(provider.name, this.now());
    const refreshed = await this.ensureModels(provider, { force: true, routing: true });
    return refreshed.find((model) => model.id === modelId) ?? found;
  }

  private settings(): DiscoveryConfig {
    return this.config.discovery ?? DEFAULT_DISCOVERY_CONFIG;
  }

  private async ensureModels(
    provider: ProviderConfig,
    options: EnsureOptions,
  ): Promise<CatalogModel[]> {
    const settings = this.settings();
    const ttlMs = options.routing
      ? Math.max(settings.ttlSeconds * 1000, ROUTING_CATALOG_TTL_MS)
      : settings.ttlSeconds * 1000;
    const cached = this.cache.get(provider.name);
    if (
      !options.force &&
      cached !== undefined &&
      ttlMs > 0 &&
      this.now() - cached.fetchedAt < ttlMs
    ) {
      return cached.models;
    }
    const retryAfter = this.failureRetryAfter.get(provider.name);
    if (cached !== undefined && retryAfter !== undefined && this.now() < retryAfter) {
      return cached.models;
    }
    const pending = this.inflight.get(provider.name);
    if (pending !== undefined) return pending;
    const promise = this.fetchAndCache(provider, settings).finally(() => {
      this.inflight.delete(provider.name);
    });
    this.inflight.set(provider.name, promise);
    return promise;
  }

  private async fetchAndCache(
    provider: ProviderConfig,
    settings: DiscoveryConfig,
  ): Promise<CatalogModel[]> {
    try {
      const models = await this.fetchCatalog(provider, settings.timeoutMs);
      this.failureRetryAfter.delete(provider.name);
      this.cache.set(provider.name, { models, fetchedAt: this.now() });
      return models;
    } catch (error) {
      this.failureRetryAfter.set(provider.name, this.now() + FAILURE_RETRY_GUARD_MS);
      this.logger.warn(
        `Failed to fetch model catalog from provider "${provider.name}": ${errorMessage(error)}`,
      );
      const cached = this.cache.get(provider.name);
      if (cached !== undefined) return cached.models;
      throw new GatewayError({
        status: 503,
        message: `Failed to load the model catalog for provider "${provider.name}": ${errorMessage(error)}`,
        type: "server_error",
        code: "catalog_unavailable",
        cause: error,
      });
    }
  }

  private async fetchCatalog(provider: ProviderConfig, timeoutMs: number): Promise<CatalogModel[]> {
    try {
      return await this.fetchCatalogPages(provider, timeoutMs, true);
    } catch (error) {
      if (!hasCatalogAuth(provider) || !isAuthError(error)) throw error;
      if (!this.authFallbackWarned.has(provider.name)) {
        this.authFallbackWarned.add(provider.name);
        this.logger.warn(
          `Model catalog for provider "${provider.name}" rejected the API key; using the public catalog.`,
        );
      }
      return await this.fetchCatalogPages(provider, timeoutMs, false);
    }
  }

  private async fetchCatalogPages(
    provider: ProviderConfig,
    timeoutMs: number,
    authenticated: boolean,
  ): Promise<CatalogModel[]> {
    const catalogProvider = this.catalogProvider(provider, authenticated);
    const target = createResolvedTarget(
      { providerName: provider.name, provider: catalogProvider, model: "" },
      this.env,
    );
    const models: CatalogModel[] = [];
    const seen = new Set<string>();
    const seenPageTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
      const request = buildOpenAIModelsRequest(target, pageToken);
      const handle = await sendUpstream(openAIChatAdapter, target, request, {
        signal: NEVER_ABORT,
        timeoutMs,
      });
      const json = await readUpstreamJson(handle, target);
      const parsed = parseCatalogPage(json);
      if (parsed === undefined) {
        throw new Error("model catalog response has no data array");
      }
      for (const model of parsed.models) {
        if (seen.has(model.id)) continue;
        seen.add(model.id);
        models.push(model);
      }
      const next = parsed.nextPageToken;
      if (next === undefined || next.length === 0 || seenPageTokens.has(next)) break;
      seenPageTokens.add(next);
      pageToken = next;
    }
    if (models.length > 0 && !models.some(hasProtocols)) {
      throw new Error("model catalog has no native API metadata");
    }
    return models;
  }

  private catalogProvider(provider: ProviderConfig, authenticated: boolean): ProviderConfig {
    const headers = { ...provider.headers };
    if (!authenticated) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === "authorization") delete headers[key];
      }
    }
    const catalogProvider: ProviderConfig = {
      ...provider,
      kind: "openai-chat",
      baseUrl: catalogBaseUrl(provider.baseUrl),
      headers,
    };
    if (!authenticated) delete catalogProvider.apiKeyEnv;
    return catalogProvider;
  }
}
