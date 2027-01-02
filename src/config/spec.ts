// Shared config definition: the parser validates against these field specs and
// the JSON Schema generator derives modelmadoguchi.schema.json from them.
export const PROVIDER_KINDS = [
  "openai-chat",
  "openai-responses",
  "anthropic",
  "google",
  "auto",
] as const;

export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const MAX_TOKENS_FIELDS = ["max_tokens", "max_completion_tokens"] as const;

export type MaxTokensField = (typeof MAX_TOKENS_FIELDS)[number];

export const USAGE_SOURCES = [
  "opencode-go",
  "opencode-console",
  "openrouter",
  "deepseek",
  "moonshot",
] as const;

export type UsageSourceId = (typeof USAGE_SOURCES)[number];

export const USAGE_APIS = ["auto", "none", ...USAGE_SOURCES] as const;

export type UsageApi = (typeof USAGE_APIS)[number];

export const CONFIG_DEFAULTS = {
  server: { host: "127.0.0.1", port: 8787 },
  responses: { ttlSeconds: 3600, maxEntries: 1000 },
  discovery: { enabled: true, ttlSeconds: 0, timeoutMs: 10_000 },
  usage: { ttlSeconds: 0, timeoutMs: 10_000 },
  provider: {
    baseUrls: {
      "openai-chat": "https://api.openai.com/v1",
      "openai-responses": "https://api.openai.com/v1",
      anthropic: "https://api.anthropic.com/v1",
      google: "https://generativelanguage.googleapis.com/v1beta",
      auto: "https://opencode.ai/inference/go",
    },
    timeoutMs: 120_000,
    discoverModels: true,
    usageApi: "auto",
    maxTokensField: "max_completion_tokens",
    anthropicVersion: "2023-06-01",
    sendSamplingParams: true,
    defaultMaxTokens: 8192,
  },
} as const;

export type FieldType =
  | "string"
  | "boolean"
  | "number"
  | "integer"
  | "stringArray"
  | "stringRecord";

export interface FieldContext {
  kind?: ProviderKind;
}

export interface FieldSpec {
  key: string;
  type: FieldType;
  description: string;
  required?: boolean;
  /** Literal default used by both the parser and the generated JSON Schema. */
  defaultValue?: unknown;
  /** Computed default for the parser only (for example, kind-dependent URLs). */
  defaultFactory?: (context: FieldContext) => unknown;
  enum?: readonly string[];
  enumMessage?: (path: string, key: string) => string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minLength?: number;
  constraintMessage?: (path: string, key: string) => string;
  /** Provider kinds this option applies to; omitted means every provider kind. */
  kinds?: readonly ProviderKind[];
  transform?: (value: unknown) => unknown;
}

export interface ObjectSectionSpec {
  key: string;
  kind: "object";
  description: string;
  fields: readonly FieldSpec[];
}

export interface MapSectionSpec {
  key: string;
  kind: "map";
  description: string;
  propertyNames: { type: "string"; minLength: number; pattern?: string };
  /** `$defs` name for the map value schema. */
  valueRef: string;
  itemDescription: string;
  itemFields: readonly FieldSpec[];
}

export type RootSectionSpec = ObjectSectionSpec | MapSectionSpec;

function positiveIntegerMessage(path: string, key: string): string {
  return `${path}.${key} must be a positive integer`;
}

function nonNegativeIntegerMessage(path: string, key: string): string {
  return `${path}.${key} must be a non-negative integer`;
}

function positiveNumberMessage(path: string, key: string): string {
  return `${path}.${key} must be a positive number`;
}

function trimString(value: unknown): unknown {
  return typeof value === "string" ? value.trim() : value;
}

function normalizeBaseUrl(value: unknown): unknown {
  return typeof value === "string" ? value.trim().replace(/\/+$/, "") : value;
}

function baseUrlDefault(context: FieldContext): string {
  const kind = context.kind;
  if (kind === undefined) throw new Error("internal: provider kind is required");
  return CONFIG_DEFAULTS.provider.baseUrls[kind];
}

function baseUrlDescription(): string {
  const baseUrls = CONFIG_DEFAULTS.provider.baseUrls;
  return [
    "Upstream API base URL.",
    `For auto, the catalog root; the model catalog is fetched from {base_url}/v1/models (or {base_url}/models when base_url ends in /v1).`,
    `Defaults: openai-chat/openai-responses ${baseUrls["openai-chat"]},`,
    `anthropic ${baseUrls.anthropic}, google ${baseUrls.google}, auto ${baseUrls.auto}.`,
  ].join(" ");
}

export const PROVIDER_KIND_FIELD: FieldSpec = {
  key: "kind",
  type: "string",
  required: true,
  enum: PROVIDER_KINDS,
  enumMessage: (path, key) => `${path}.${key} must be one of: ${PROVIDER_KINDS.join(", ")}`,
  description:
    'Upstream wire format, or "auto" to select a model\'s native wire format from the upstream catalog.',
};

export const SERVER_FIELDS: readonly FieldSpec[] = [
  {
    key: "host",
    type: "string",
    defaultValue: CONFIG_DEFAULTS.server.host,
    description: "Bind host. Overridden by the --host CLI option.",
  },
  {
    key: "port",
    type: "integer",
    minimum: 1,
    maximum: 65535,
    defaultValue: CONFIG_DEFAULTS.server.port,
    constraintMessage: () => "server.port must be an integer between 1 and 65535",
    description: "Bind port (1-65535). Overridden by the --port CLI option.",
  },
];

export const AUTH_FIELDS: readonly FieldSpec[] = [
  {
    key: "api_keys",
    type: "stringArray",
    description:
      "Accepted downstream API keys. Clients send Authorization: Bearer <key>. Required unless MODELMADOGUCHI_API_KEYS is set.",
  },
];

export const PROVIDER_FIELDS: readonly FieldSpec[] = [
  PROVIDER_KIND_FIELD,
  {
    key: "base_url",
    type: "string",
    minLength: 1,
    transform: normalizeBaseUrl,
    defaultFactory: baseUrlDefault,
    constraintMessage: () => "base_url must not be empty",
    description: baseUrlDescription(),
  },
  {
    key: "api_key_env",
    type: "string",
    description:
      "Environment variable holding the upstream API key. Omit for unauthenticated local servers.",
  },
  {
    key: "headers",
    type: "stringRecord",
    defaultFactory: () => ({}),
    description: "Extra headers sent to the upstream provider.",
  },
  {
    key: "timeout_ms",
    type: "number",
    exclusiveMinimum: 0,
    defaultValue: CONFIG_DEFAULTS.provider.timeoutMs,
    constraintMessage: positiveNumberMessage,
    description: "Upstream request timeout in milliseconds.",
  },
  {
    key: "discover_models",
    type: "boolean",
    defaultValue: CONFIG_DEFAULTS.provider.discoverModels,
    description:
      "Whether GET /v1/models may query this provider's model list. For auto, the catalog is still fetched for routing.",
  },
  {
    key: "usage_api",
    type: "string",
    enum: USAGE_APIS,
    enumMessage: (path, key) => `${path}.${key} must be one of: ${USAGE_APIS.join(", ")}`,
    defaultValue: CONFIG_DEFAULTS.provider.usageApi,
    description:
      'Upstream usage API queried by GET /v1/usage: "auto" (default) detects from kind and base_url, "none" opts out, or force "opencode-go", "opencode-console", "openrouter", "deepseek", or "moonshot".',
  },
  {
    key: "max_tokens_field",
    type: "string",
    enum: MAX_TOKENS_FIELDS,
    enumMessage: (path, key) => `${path}.${key} must be "max_tokens" or "max_completion_tokens"`,
    defaultValue: CONFIG_DEFAULTS.provider.maxTokensField,
    kinds: ["openai-chat", "auto"],
    description:
      'openai-chat only (also applies to auto when it selects openai-chat). Output token limit field: "max_completion_tokens" (default) or "max_tokens" for older OpenAI-compatible servers.',
  },
  {
    key: "anthropic_version",
    type: "string",
    defaultValue: CONFIG_DEFAULTS.provider.anthropicVersion,
    kinds: ["anthropic", "auto"],
    description:
      "anthropic only (also applies to auto when it selects anthropic). Value sent in the anthropic-version header.",
  },
  {
    key: "send_sampling_params",
    type: "boolean",
    defaultValue: CONFIG_DEFAULTS.provider.sendSamplingParams,
    kinds: ["anthropic", "auto"],
    description:
      "anthropic only (also applies to auto when it selects anthropic). Whether to forward sampling parameters (temperature, top_p, top_k).",
  },
  {
    key: "default_max_tokens",
    type: "integer",
    minimum: 0,
    defaultValue: CONFIG_DEFAULTS.provider.defaultMaxTokens,
    constraintMessage: nonNegativeIntegerMessage,
    kinds: ["anthropic", "auto"],
    description:
      "anthropic only (also applies to auto when it selects anthropic). max_tokens used when the downstream request does not specify one.",
  },
];

export const MODEL_FIELDS: readonly FieldSpec[] = [
  {
    key: "target",
    type: "string",
    required: true,
    minLength: 1,
    transform: trimString,
    constraintMessage: (path, key) => `${path}.${key} is required`,
    description: 'Target in "provider/model" form. The provider must be defined under [providers].',
  },
];

export const RESPONSES_FIELDS: readonly FieldSpec[] = [
  {
    key: "ttl_seconds",
    type: "integer",
    minimum: 1,
    defaultValue: CONFIG_DEFAULTS.responses.ttlSeconds,
    constraintMessage: positiveIntegerMessage,
    description: "Seconds a stored response is kept.",
  },
  {
    key: "max_entries",
    type: "integer",
    minimum: 1,
    defaultValue: CONFIG_DEFAULTS.responses.maxEntries,
    constraintMessage: positiveIntegerMessage,
    description: "Maximum number of stored responses.",
  },
];

export const DISCOVERY_FIELDS: readonly FieldSpec[] = [
  {
    key: "enabled",
    type: "boolean",
    defaultValue: CONFIG_DEFAULTS.discovery.enabled,
    description: "Whether upstream model discovery is enabled.",
  },
  {
    key: "ttl_seconds",
    type: "integer",
    minimum: 0,
    defaultValue: CONFIG_DEFAULTS.discovery.ttlSeconds,
    constraintMessage: nonNegativeIntegerMessage,
    description: "Per-provider discovery cache TTL in seconds. 0 disables caching.",
  },
  {
    key: "timeout_ms",
    type: "number",
    exclusiveMinimum: 0,
    defaultValue: CONFIG_DEFAULTS.discovery.timeoutMs,
    constraintMessage: positiveNumberMessage,
    description: "Timeout in milliseconds for each upstream model-list request.",
  },
];

export const USAGE_FIELDS: readonly FieldSpec[] = [
  {
    key: "ttl_seconds",
    type: "integer",
    minimum: 0,
    defaultValue: CONFIG_DEFAULTS.usage.ttlSeconds,
    constraintMessage: nonNegativeIntegerMessage,
    description: "Per-provider usage cache TTL in seconds. 0 disables caching.",
  },
  {
    key: "timeout_ms",
    type: "number",
    exclusiveMinimum: 0,
    defaultValue: CONFIG_DEFAULTS.usage.timeoutMs,
    constraintMessage: positiveNumberMessage,
    description: "Timeout in milliseconds for each upstream usage request.",
  },
];

const PROVIDER_DESCRIPTION =
  "An upstream provider. Keys that do not apply to the provider kind are ignored with a warning.";

const MODEL_DESCRIPTION = "A model alias definition.";

export const ROOT_SECTIONS: readonly RootSectionSpec[] = [
  {
    key: "server",
    kind: "object",
    description: "HTTP server bind settings.",
    fields: SERVER_FIELDS,
  },
  {
    key: "auth",
    kind: "object",
    description:
      "Downstream client authentication. MODELMADOGUCHI_API_KEYS (comma-separated) overrides api_keys.",
    fields: AUTH_FIELDS,
  },
  {
    key: "providers",
    kind: "map",
    description: "Upstream providers keyed by provider name (non-empty, no '/').",
    propertyNames: { type: "string", minLength: 1, pattern: "^[^/]+$" },
    valueRef: "provider",
    itemDescription: PROVIDER_DESCRIPTION,
    itemFields: PROVIDER_FIELDS,
  },
  {
    key: "models",
    kind: "map",
    description: 'Model aliases keyed by alias. An alias is usable as the request "model" value.',
    propertyNames: { type: "string", minLength: 1 },
    valueRef: "model",
    itemDescription: MODEL_DESCRIPTION,
    itemFields: MODEL_FIELDS,
  },
  {
    key: "responses",
    kind: "object",
    description: "In-memory state for the Responses API previous_response_id.",
    fields: RESPONSES_FIELDS,
  },
  {
    key: "discovery",
    kind: "object",
    description: "Upstream model discovery for GET /v1/models.",
    fields: DISCOVERY_FIELDS,
  },
  {
    key: "usage",
    kind: "object",
    description: "Upstream usage aggregation for GET /v1/usage.",
    fields: USAGE_FIELDS,
  },
];

function keysOf(fields: readonly FieldSpec[]): string[] {
  return fields.map((field) => field.key);
}

function providerOptionKeys(kind: ProviderKind): string[] {
  return PROVIDER_FIELDS.filter((field) => field.kinds?.includes(kind) === true).map(
    (field) => field.key,
  );
}

const PROVIDER_COMMON_FIELDS = PROVIDER_FIELDS.filter((field) => field.kinds === undefined);

export const PROVIDER_OPTION_KEYS: Readonly<Record<ProviderKind, readonly string[]>> = {
  "openai-chat": providerOptionKeys("openai-chat"),
  "openai-responses": providerOptionKeys("openai-responses"),
  anthropic: providerOptionKeys("anthropic"),
  google: providerOptionKeys("google"),
  auto: providerOptionKeys("auto"),
};

export const CONFIG_KEYS = {
  root: ROOT_SECTIONS.map((section) => section.key),
  server: keysOf(SERVER_FIELDS),
  auth: keysOf(AUTH_FIELDS),
  responses: keysOf(RESPONSES_FIELDS),
  discovery: keysOf(DISCOVERY_FIELDS),
  usage: keysOf(USAGE_FIELDS),
  model: keysOf(MODEL_FIELDS),
  providerCommon: keysOf(PROVIDER_COMMON_FIELDS),
};
