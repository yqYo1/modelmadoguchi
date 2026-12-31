import { isRecord } from "../util/json";

export const PROVIDER_KINDS = ["openai-chat", "openai-responses", "anthropic", "google"] as const;

export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const MAX_TOKENS_FIELDS = ["max_tokens", "max_completion_tokens"] as const;

export type MaxTokensField = (typeof MAX_TOKENS_FIELDS)[number];

export const CONFIG_KEYS = {
  root: ["server", "auth", "providers", "models", "responses", "discovery"],
  server: ["host", "port"],
  auth: ["api_keys"],
  responses: ["ttl_seconds", "max_entries"],
  discovery: ["enabled", "ttl_seconds", "timeout_ms"],
  model: ["target"],
  providerCommon: ["kind", "base_url", "api_key_env", "headers", "timeout_ms", "discover_models"],
} as const;

export const PROVIDER_OPTION_KEYS: Readonly<Record<ProviderKind, readonly string[]>> = {
  "openai-chat": ["max_tokens_field"],
  "openai-responses": [],
  anthropic: ["anthropic_version", "send_sampling_params", "default_max_tokens"],
  google: [],
};

export interface ProviderConfig {
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKeyEnv?: string;
  headers: Record<string, string>;
  timeoutMs: number;
  /** Whether GET /v1/models may query this provider's /models endpoint. Defaults to true. */
  discoverModels?: boolean;
  maxTokensField: MaxTokensField;
  anthropicVersion: string;
  sendSamplingParams: boolean;
  defaultMaxTokens: number;
}

export interface ModelConfig {
  alias: string;
  target: string;
}

export interface ServerConfig {
  host: string;
  port: number;
}

export interface AuthConfig {
  apiKeys: string[];
}

export interface ResponsesStateConfig {
  ttlSeconds: number;
  maxEntries: number;
}

export interface DiscoveryConfig {
  enabled: boolean;
  /** 0 disables caching so every GET /v1/models reflects upstream changes. */
  ttlSeconds: number;
  timeoutMs: number;
}

export interface Config {
  server: ServerConfig;
  auth: AuthConfig;
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelConfig>;
  responses: ResponsesStateConfig;
  discovery?: DiscoveryConfig;
}

export interface ConfigParseResult {
  config: Config;
  warnings: string[];
}

export interface ParseConfigOptions {
  env?: Readonly<Record<string, string | undefined>>;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_RESPONSES_TTL_SECONDS = 3600;
const DEFAULT_RESPONSES_MAX_ENTRIES = 1000;
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192;
const DEFAULT_MAX_TOKENS_FIELD: MaxTokensField = "max_completion_tokens";
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;

export const DEFAULT_DISCOVERY_CONFIG: DiscoveryConfig = {
  enabled: true,
  ttlSeconds: 0,
  timeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS,
};

const DEFAULT_BASE_URLS: Readonly<Record<ProviderKind, string>> = {
  "openai-chat": "https://api.openai.com/v1",
  "openai-responses": "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
};

export const CONFIG_DEFAULTS = {
  server: { host: DEFAULT_HOST, port: DEFAULT_PORT },
  responses: {
    ttlSeconds: DEFAULT_RESPONSES_TTL_SECONDS,
    maxEntries: DEFAULT_RESPONSES_MAX_ENTRIES,
  },
  discovery: { ...DEFAULT_DISCOVERY_CONFIG },
  provider: {
    baseUrls: DEFAULT_BASE_URLS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    discoverModels: true,
    maxTokensField: DEFAULT_MAX_TOKENS_FIELD,
    anthropicVersion: DEFAULT_ANTHROPIC_VERSION,
    sendSamplingParams: true,
    defaultMaxTokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
  },
} as const;

export function isProviderKind(value: string): value is ProviderKind {
  return PROVIDER_KINDS.some((kind) => kind === value);
}

function isMaxTokensField(value: string): value is MaxTokensField {
  return MAX_TOKENS_FIELDS.some((field) => field === value);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ConfigError(`${path} must be a table/object`);
  return value;
}

function joinPath(prefix: string, key: string): string {
  return prefix.length === 0 ? key : `${prefix}.${key}`;
}

function warnUnknown(
  record: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  warnings: string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      warnings.push(`Unsupported config key "${joinPath(prefix, key)}" ignored.`);
    }
  }
}

function optionalString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ConfigError(`${path}.${key} must be a string`);
  return value;
}

function optionalNumber(
  record: Record<string, unknown>,
  key: string,
  path: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${path}.${key} must be a number`);
  }
  return value;
}

function optionalBoolean(
  record: Record<string, unknown>,
  key: string,
  path: string,
): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ConfigError(`${path}.${key} must be a boolean`);
  return value;
}

function optionalStringArray(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ConfigError(`${path}.${key} must be an array of strings`);
  }
  return value;
}

function optionalStringRecord(
  record: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, string> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ConfigError(`${path}.${key} must be a table of strings`);
  const result: Record<string, string> = {};
  for (const [headerName, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string") {
      throw new ConfigError(`${path}.${key}.${headerName} must be a string`);
    }
    result[headerName] = headerValue;
  }
  return result;
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) throw new ConfigError("base_url must not be empty");
  return trimmed.replace(/\/+$/, "");
}

function parseServer(value: unknown, warnings: string[]): ServerConfig {
  if (value === undefined) return { host: DEFAULT_HOST, port: DEFAULT_PORT };
  const record = expectRecord(value, "server");
  warnUnknown(record, CONFIG_KEYS.server, "server", warnings);
  const host = optionalString(record, "host", "server") ?? DEFAULT_HOST;
  const port = optionalNumber(record, "port", "server") ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("server.port must be an integer between 1 and 65535");
  }
  return { host, port };
}

function parseAuth(
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
  warnings: string[],
): AuthConfig {
  let configKeys: string[] = [];
  if (value !== undefined) {
    const record = expectRecord(value, "auth");
    warnUnknown(record, CONFIG_KEYS.auth, "auth", warnings);
    const keys = optionalStringArray(record, "api_keys", "auth");
    if (keys !== undefined) {
      configKeys = keys.map((key) => key.trim()).filter((key) => key.length > 0);
    }
  }
  const envRaw = env.MODELMADOGUCHI_API_KEYS;
  const envKeys =
    envRaw === undefined
      ? []
      : envRaw
          .split(",")
          .map((key) => key.trim())
          .filter((key) => key.length > 0);
  return { apiKeys: envKeys.length > 0 ? envKeys : configKeys };
}

function providerSpecificKeys(kind: ProviderKind): readonly string[] {
  return PROVIDER_OPTION_KEYS[kind];
}

function parseAnthropicOptions(
  record: Record<string, unknown>,
  path: string,
  provider: ProviderConfig,
): void {
  const version = optionalString(record, "anthropic_version", path);
  if (version !== undefined) provider.anthropicVersion = version;
  const sendSampling = optionalBoolean(record, "send_sampling_params", path);
  if (sendSampling !== undefined) provider.sendSamplingParams = sendSampling;
  const maxTokens = optionalNumber(record, "default_max_tokens", path);
  if (maxTokens !== undefined) {
    if (!Number.isInteger(maxTokens) || maxTokens < 0) {
      throw new ConfigError(`${path}.default_max_tokens must be a non-negative integer`);
    }
    provider.defaultMaxTokens = maxTokens;
  }
}

function parseOpenAIChatOptions(
  record: Record<string, unknown>,
  path: string,
  provider: ProviderConfig,
): void {
  const field = optionalString(record, "max_tokens_field", path);
  if (field === undefined) return;
  if (!isMaxTokensField(field)) {
    throw new ConfigError(
      `${path}.max_tokens_field must be "max_tokens" or "max_completion_tokens"`,
    );
  }
  provider.maxTokensField = field;
}

function parseProvider(name: string, value: unknown, warnings: string[]): ProviderConfig {
  const path = `providers.${name}`;
  const record = expectRecord(value, path);
  const kindRaw = optionalString(record, "kind", path);
  if (kindRaw === undefined) throw new ConfigError(`${path}.kind is required`);
  if (!isProviderKind(kindRaw)) {
    throw new ConfigError(
      `${path}.kind must be one of: openai-chat, openai-responses, anthropic, google`,
    );
  }
  const kind = kindRaw;
  warnUnknown(
    record,
    [...CONFIG_KEYS.providerCommon, ...providerSpecificKeys(kind)],
    path,
    warnings,
  );
  const provider: ProviderConfig = {
    name,
    kind,
    baseUrl: normalizeBaseUrl(optionalString(record, "base_url", path) ?? DEFAULT_BASE_URLS[kind]),
    headers: optionalStringRecord(record, "headers", path) ?? {},
    timeoutMs: optionalNumber(record, "timeout_ms", path) ?? DEFAULT_TIMEOUT_MS,
    discoverModels: true,
    maxTokensField: DEFAULT_MAX_TOKENS_FIELD,
    anthropicVersion: DEFAULT_ANTHROPIC_VERSION,
    sendSamplingParams: true,
    defaultMaxTokens: DEFAULT_ANTHROPIC_MAX_TOKENS,
  };
  if (!Number.isFinite(provider.timeoutMs) || provider.timeoutMs <= 0) {
    throw new ConfigError(`${path}.timeout_ms must be a positive number`);
  }
  const apiKeyEnv = optionalString(record, "api_key_env", path);
  if (apiKeyEnv !== undefined) provider.apiKeyEnv = apiKeyEnv;
  const discoverModels = optionalBoolean(record, "discover_models", path);
  if (discoverModels !== undefined) provider.discoverModels = discoverModels;
  if (kind === "openai-chat") parseOpenAIChatOptions(record, path, provider);
  if (kind === "anthropic") parseAnthropicOptions(record, path, provider);
  return provider;
}

function parseProviders(value: unknown, warnings: string[]): Record<string, ProviderConfig> {
  if (value === undefined) return {};
  const record = expectRecord(value, "providers");
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, rawProvider] of Object.entries(record)) {
    if (name.trim().length === 0) throw new ConfigError("Provider name must not be empty");
    if (name.includes("/")) {
      throw new ConfigError(`Provider name "${name}" must not contain "/"`);
    }
    providers[name] = parseProvider(name, rawProvider, warnings);
  }
  return providers;
}

function parseModels(
  value: unknown,
  providers: Readonly<Record<string, ProviderConfig>>,
  warnings: string[],
): Record<string, ModelConfig> {
  if (value === undefined) return {};
  const record = expectRecord(value, "models");
  const models: Record<string, ModelConfig> = {};
  for (const [alias, rawModel] of Object.entries(record)) {
    const path = `models.${alias}`;
    if (alias.trim().length === 0) throw new ConfigError("Model alias must not be empty");
    const modelRecord = expectRecord(rawModel, path);
    warnUnknown(modelRecord, CONFIG_KEYS.model, path, warnings);
    const target = optionalString(modelRecord, "target", path);
    if (target === undefined || target.trim().length === 0) {
      throw new ConfigError(`${path}.target is required`);
    }
    validateTarget(target.trim(), providers, path);
    models[alias] = { alias, target: target.trim() };
  }
  return models;
}

function validateTarget(
  target: string,
  providers: Readonly<Record<string, ProviderConfig>>,
  path: string,
): void {
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) {
    throw new ConfigError(`${path}.target must be "provider/model"`);
  }
  const providerName = target.slice(0, slash);
  if (providers[providerName] === undefined) {
    throw new ConfigError(`${path}.target references unknown provider "${providerName}"`);
  }
}

function parseResponses(value: unknown, warnings: string[]): ResponsesStateConfig {
  if (value === undefined) {
    return { ttlSeconds: DEFAULT_RESPONSES_TTL_SECONDS, maxEntries: DEFAULT_RESPONSES_MAX_ENTRIES };
  }
  const record = expectRecord(value, "responses");
  warnUnknown(record, CONFIG_KEYS.responses, "responses", warnings);
  const ttlSeconds =
    optionalNumber(record, "ttl_seconds", "responses") ?? DEFAULT_RESPONSES_TTL_SECONDS;
  const maxEntries =
    optionalNumber(record, "max_entries", "responses") ?? DEFAULT_RESPONSES_MAX_ENTRIES;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new ConfigError("responses.ttl_seconds must be a positive integer");
  }
  if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
    throw new ConfigError("responses.max_entries must be a positive integer");
  }
  return { ttlSeconds, maxEntries };
}

function parseDiscovery(value: unknown, warnings: string[]): DiscoveryConfig {
  if (value === undefined) return { ...DEFAULT_DISCOVERY_CONFIG };
  const record = expectRecord(value, "discovery");
  warnUnknown(record, CONFIG_KEYS.discovery, "discovery", warnings);
  const enabled =
    optionalBoolean(record, "enabled", "discovery") ?? DEFAULT_DISCOVERY_CONFIG.enabled;
  const ttlSeconds =
    optionalNumber(record, "ttl_seconds", "discovery") ?? DEFAULT_DISCOVERY_CONFIG.ttlSeconds;
  const timeoutMs =
    optionalNumber(record, "timeout_ms", "discovery") ?? DEFAULT_DISCOVERY_CONFIG.timeoutMs;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 0) {
    throw new ConfigError("discovery.ttl_seconds must be a non-negative integer");
  }
  if (timeoutMs <= 0) {
    throw new ConfigError("discovery.timeout_ms must be a positive number");
  }
  return { enabled, ttlSeconds, timeoutMs };
}

export function parseConfig(raw: unknown, options: ParseConfigOptions = {}): ConfigParseResult {
  const env = options.env ?? process.env;
  const warnings: string[] = [];
  const root = expectRecord(raw, "config");
  warnUnknown(root, CONFIG_KEYS.root, "", warnings);
  const server = parseServer(root.server, warnings);
  const auth = parseAuth(root.auth, env, warnings);
  const providers = parseProviders(root.providers, warnings);
  const models = parseModels(root.models, providers, warnings);
  const responses = parseResponses(root.responses, warnings);
  const discovery = parseDiscovery(root.discovery, warnings);
  if (auth.apiKeys.length === 0) {
    throw new ConfigError(
      "No downstream API keys configured. Set [auth] api_keys or MODELMADOGUCHI_API_KEYS.",
    );
  }
  return {
    config: { server, auth, providers, models, responses, discovery },
    warnings,
  };
}
