// Config parser driven by the shared field definitions in spec.ts. Field
// metadata and validation constraints belong there, not in this file.
import { getString, isNumber, isRecord, readStringArray } from "../util/json";
import {
  AUTH_FIELDS,
  CONFIG_DEFAULTS,
  CONFIG_KEYS,
  DISCOVERY_FIELDS,
  HEADER_RULE_FIELDS,
  MAX_TOKENS_FIELDS,
  MODEL_FIELDS,
  PROVIDER_FIELDS,
  PROVIDER_KIND_FIELD,
  PROVIDER_KINDS,
  PROVIDER_OPTION_KEYS,
  REQUEST_HEADERS_FIELDS,
  RESPONSES_FIELDS,
  SERVER_FIELDS,
  type FieldContext,
  type FieldSpec,
  type MaxTokensField,
  type ProviderKind,
} from "./spec";

export { CONFIG_DEFAULTS, CONFIG_KEYS, MAX_TOKENS_FIELDS, PROVIDER_KINDS, PROVIDER_OPTION_KEYS };
export type { MaxTokensField, ProviderKind };

/** Provider kinds that name a concrete upstream wire format. */
export type WireProviderKind = Exclude<ProviderKind, "auto">;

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

export interface RequestHeadersConfig {
  forward: boolean;
  exclude: string[];
}

export interface HeaderRuleConfig {
  models?: string[];
  upstreamModels?: string[];
  providers?: string[];
  providerKinds?: string[];
  upstreamKinds?: string[];
  requestHeaders?: Record<string, string>;
  headerExists?: string[];
  headerAbsent?: string[];
  set?: Record<string, string>;
  remove?: string[];
}

export interface Config {
  server: ServerConfig;
  auth: AuthConfig;
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelConfig>;
  responses: ResponsesStateConfig;
  discovery?: DiscoveryConfig;
  requestHeaders: RequestHeadersConfig;
  headerRules: HeaderRuleConfig[];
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

export const DEFAULT_DISCOVERY_CONFIG: DiscoveryConfig = { ...CONFIG_DEFAULTS.discovery };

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

function allowedKeys(fields: readonly FieldSpec[]): readonly string[] {
  return fields.map((field) => field.key);
}

function toCamelCase(key: string): string {
  return key
    .split("_")
    .map((part, index) => (index === 0 ? part : `${part.charAt(0).toUpperCase()}${part.slice(1)}`))
    .join("");
}

function cloneDefault(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (isRecord(value)) return { ...value };
  return value;
}

function validateStringRecord(raw: unknown, label: string): Record<string, string> {
  if (!isRecord(raw)) throw new ConfigError(`${label} must be a table of strings`);
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string") throw new ConfigError(`${label}.${name} must be a string`);
    result[name] = value;
  }
  return result;
}

function validateFieldType(raw: unknown, path: string, field: FieldSpec): unknown {
  const label = `${path}.${field.key}`;
  if (field.type === "string") {
    if (typeof raw !== "string") throw new ConfigError(`${label} must be a string`);
    return raw;
  }
  if (field.type === "boolean") {
    if (typeof raw !== "boolean") throw new ConfigError(`${label} must be a boolean`);
    return raw;
  }
  if (field.type === "number" || field.type === "integer") {
    if (!isNumber(raw)) throw new ConfigError(`${label} must be a number`);
    return raw;
  }
  if (field.type === "stringArray") {
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
      throw new ConfigError(`${label} must be an array of strings`);
    }
    return raw;
  }
  return validateStringRecord(raw, label);
}

function constraintError(path: string, field: FieldSpec): ConfigError {
  const message = field.constraintMessage?.(path, field.key) ?? `${path}.${field.key} is invalid`;
  return new ConfigError(message);
}

function checkEnumConstraint(value: unknown, path: string, field: FieldSpec): void {
  if (field.enum === undefined || typeof value !== "string") return;
  if (field.enum.includes(value)) return;
  const message =
    field.enumMessage?.(path, field.key) ??
    `${path}.${field.key} must be one of: ${field.enum.join(", ")}`;
  throw new ConfigError(message);
}

function checkStringConstraint(value: unknown, path: string, field: FieldSpec): void {
  if (field.type !== "string" || typeof value !== "string" || field.minLength === undefined) {
    return;
  }
  if (value.length < field.minLength) throw constraintError(path, field);
}

function checkNumberConstraint(value: unknown, path: string, field: FieldSpec): void {
  if ((field.type !== "number" && field.type !== "integer") || typeof value !== "number") {
    return;
  }
  if (field.type === "integer" && !Number.isInteger(value)) throw constraintError(path, field);
  if (field.minimum !== undefined && value < field.minimum) throw constraintError(path, field);
  if (field.maximum !== undefined && value > field.maximum) throw constraintError(path, field);
  if (field.exclusiveMinimum !== undefined && value <= field.exclusiveMinimum) {
    throw constraintError(path, field);
  }
}

function applyFieldConstraints(rawValue: unknown, path: string, field: FieldSpec): unknown {
  const value = field.transform === undefined ? rawValue : field.transform(rawValue);
  checkEnumConstraint(value, path, field);
  checkStringConstraint(value, path, field);
  checkNumberConstraint(value, path, field);
  return value;
}

function parseField(
  record: Record<string, unknown>,
  path: string,
  field: FieldSpec,
  context: FieldContext,
): unknown {
  const raw = record[field.key];
  if (raw === undefined) {
    if (field.required === true) throw new ConfigError(`${path}.${field.key} is required`);
    if (field.defaultFactory !== undefined) {
      return applyFieldConstraints(field.defaultFactory(context), path, field);
    }
    if (field.defaultValue === undefined) return undefined;
    return applyFieldConstraints(cloneDefault(field.defaultValue), path, field);
  }
  return applyFieldConstraints(validateFieldType(raw, path, field), path, field);
}

function parseFields(
  record: Record<string, unknown>,
  path: string,
  fields: readonly FieldSpec[],
  context: FieldContext,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const value = parseField(record, path, field, context);
    if (value !== undefined) result[toCamelCase(field.key)] = value;
  }
  return result;
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`internal: ${key} must be a string`);
  return value;
}

function requireNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== "number") throw new Error(`internal: ${key} must be a number`);
  return value;
}

function requireBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") throw new Error(`internal: ${key} must be a boolean`);
  return value;
}

function requireStringRecord(record: Record<string, unknown>, key: string): Record<string, string> {
  const value = record[key];
  if (!isRecord(value)) throw new Error(`internal: ${key} must be a table of strings`);
  const result: Record<string, string> = {};
  for (const [name, item] of Object.entries(value)) {
    if (typeof item !== "string") throw new Error(`internal: ${key}.${name} must be a string`);
    result[name] = item;
  }
  return result;
}

function requireStringArray(record: Record<string, unknown>, key: string): string[] {
  const value = readStringArray(record[key]);
  if (value === undefined) throw new Error(`internal: ${key} must be an array of strings`);
  return value;
}

function optionalStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
  if (record[key] === undefined) return undefined;
  return requireStringArray(record, key);
}

function optionalStringRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, string> | undefined {
  if (record[key] === undefined) return undefined;
  return requireStringRecord(record, key);
}

function requireMaxTokensField(record: Record<string, unknown>, key: string): MaxTokensField {
  const value = requireString(record, key);
  if (!isMaxTokensField(value)) throw new Error(`internal: ${key} is not a valid max tokens field`);
  return value;
}

function parseServer(value: unknown, warnings: string[]): ServerConfig {
  const record = value === undefined ? {} : expectRecord(value, "server");
  if (value !== undefined) warnUnknown(record, CONFIG_KEYS.server, "server", warnings);
  const parsed = parseFields(record, "server", SERVER_FIELDS, {});
  return { host: requireString(parsed, "host"), port: requireNumber(parsed, "port") };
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
    const parsed = parseFields(record, "auth", AUTH_FIELDS, {});
    const keys = readStringArray(parsed.apiKeys) ?? [];
    configKeys = keys.map((key) => key.trim()).filter((key) => key.length > 0);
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

function parseProviderKind(record: Record<string, unknown>, path: string): ProviderKind {
  const value = parseField(record, path, PROVIDER_KIND_FIELD, {});
  if (typeof value !== "string" || !isProviderKind(value)) {
    throw new Error("internal: invalid provider kind");
  }
  return value;
}

function providerFieldsForKind(kind: ProviderKind): readonly FieldSpec[] {
  return PROVIDER_FIELDS.filter((field) => field.kinds === undefined || field.kinds.includes(kind));
}

function pickRecord(
  record: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const allowed = new Set(keys);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (allowed.has(key)) result[key] = value;
  }
  return result;
}

function parseProvider(name: string, value: unknown, warnings: string[]): ProviderConfig {
  const path = `providers.${name}`;
  const record = expectRecord(value, path);
  const kind = parseProviderKind(record, path);
  const fields = providerFieldsForKind(kind);
  warnUnknown(record, allowedKeys(fields), path, warnings);
  const filtered = pickRecord(record, allowedKeys(fields));
  const parsed = parseFields(filtered, path, PROVIDER_FIELDS, { kind });
  const provider: ProviderConfig = {
    name,
    kind,
    baseUrl: requireString(parsed, "baseUrl"),
    headers: requireStringRecord(parsed, "headers"),
    timeoutMs: requireNumber(parsed, "timeoutMs"),
    discoverModels: requireBoolean(parsed, "discoverModels"),
    maxTokensField: requireMaxTokensField(parsed, "maxTokensField"),
    anthropicVersion: requireString(parsed, "anthropicVersion"),
    sendSamplingParams: requireBoolean(parsed, "sendSamplingParams"),
    defaultMaxTokens: requireNumber(parsed, "defaultMaxTokens"),
  };
  const apiKeyEnv = getString(parsed, "apiKeyEnv");
  if (apiKeyEnv !== undefined) provider.apiKeyEnv = apiKeyEnv;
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
    const parsed = parseFields(modelRecord, path, MODEL_FIELDS, {});
    const target = requireString(parsed, "target");
    validateTarget(target, providers, path);
    models[alias] = { alias, target };
  }
  return models;
}

function parseResponses(value: unknown, warnings: string[]): ResponsesStateConfig {
  const record = value === undefined ? {} : expectRecord(value, "responses");
  if (value !== undefined) warnUnknown(record, CONFIG_KEYS.responses, "responses", warnings);
  const parsed = parseFields(record, "responses", RESPONSES_FIELDS, {});
  return {
    ttlSeconds: requireNumber(parsed, "ttlSeconds"),
    maxEntries: requireNumber(parsed, "maxEntries"),
  };
}

function parseDiscovery(value: unknown, warnings: string[]): DiscoveryConfig {
  const record = value === undefined ? {} : expectRecord(value, "discovery");
  if (value !== undefined) warnUnknown(record, CONFIG_KEYS.discovery, "discovery", warnings);
  const parsed = parseFields(record, "discovery", DISCOVERY_FIELDS, {});
  return {
    enabled: requireBoolean(parsed, "enabled"),
    ttlSeconds: requireNumber(parsed, "ttlSeconds"),
    timeoutMs: requireNumber(parsed, "timeoutMs"),
  };
}

function parseRequestHeaders(value: unknown, warnings: string[]): RequestHeadersConfig {
  const record = value === undefined ? {} : expectRecord(value, "request_headers");
  if (value !== undefined) {
    warnUnknown(record, CONFIG_KEYS.requestHeaders, "request_headers", warnings);
  }
  const parsed = parseFields(record, "request_headers", REQUEST_HEADERS_FIELDS, {});
  return {
    forward: requireBoolean(parsed, "forward"),
    exclude: requireStringArray(parsed, "exclude"),
  };
}

function parseHeaderRule(raw: unknown, index: number, warnings: string[]): HeaderRuleConfig {
  const path = `header_rules[${index}]`;
  const record = expectRecord(raw, path);
  warnUnknown(record, CONFIG_KEYS.headerRule, path, warnings);
  const parsed = parseFields(record, path, HEADER_RULE_FIELDS, {});
  const rule: HeaderRuleConfig = {};
  const models = optionalStringArray(parsed, "models");
  if (models !== undefined) rule.models = models;
  const upstreamModels = optionalStringArray(parsed, "upstreamModels");
  if (upstreamModels !== undefined) rule.upstreamModels = upstreamModels;
  const providers = optionalStringArray(parsed, "providers");
  if (providers !== undefined) rule.providers = providers;
  const providerKinds = optionalStringArray(parsed, "providerKinds");
  if (providerKinds !== undefined) rule.providerKinds = providerKinds;
  const upstreamKinds = optionalStringArray(parsed, "upstreamKinds");
  if (upstreamKinds !== undefined) rule.upstreamKinds = upstreamKinds;
  const requestHeaders = optionalStringRecord(parsed, "requestHeaders");
  if (requestHeaders !== undefined) rule.requestHeaders = requestHeaders;
  const headerExists = optionalStringArray(parsed, "headerExists");
  if (headerExists !== undefined) rule.headerExists = headerExists;
  const headerAbsent = optionalStringArray(parsed, "headerAbsent");
  if (headerAbsent !== undefined) rule.headerAbsent = headerAbsent;
  const set = optionalStringRecord(parsed, "set");
  if (set !== undefined) rule.set = set;
  const remove = optionalStringArray(parsed, "remove");
  if (remove !== undefined) rule.remove = remove;
  return rule;
}

function parseHeaderRules(value: unknown, warnings: string[]): HeaderRuleConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ConfigError("header_rules must be an array of tables ([[header_rules]])");
  }
  return value.map((item, index) => parseHeaderRule(item, index, warnings));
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
  const requestHeaders = parseRequestHeaders(root.request_headers, warnings);
  const headerRules = parseHeaderRules(root.header_rules, warnings);
  if (auth.apiKeys.length === 0) {
    throw new ConfigError(
      "No downstream API keys configured. Set [auth] api_keys or MODELMADOGUCHI_API_KEYS.",
    );
  }
  return {
    config: { server, auth, providers, models, responses, discovery, requestHeaders, headerRules },
    warnings,
  };
}
