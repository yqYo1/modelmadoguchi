import { isRecord } from "../util/json";
import { CONFIG_DEFAULTS, MAX_TOKENS_FIELDS, PROVIDER_KINDS } from "./schema";

export const CONFIG_SCHEMA_FILE = "modelmadoguchi.schema.json";

const JSON_SCHEMA_DIALECT = "https://json-schema.org/draft/2020-12/schema";
const SCHEMA_ID =
  "https://raw.githubusercontent.com/yqYo1/modelmadoguchi/main/modelmadoguchi.schema.json";
const MAX_LINE_WIDTH = 100;

type JsonSchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean";

export interface JsonSchema {
  $schema?: string;
  $id?: string;
  $comment?: string;
  title?: string;
  description?: string;
  type?: JsonSchemaType;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  $defs?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: readonly string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minLength?: number;
  pattern?: string;
  $ref?: string;
}

function schemaRef(name: string): JsonSchema {
  return { $ref: `#/$defs/${name}` };
}

function serverSchema(): JsonSchema {
  return {
    type: "object",
    description: "HTTP server bind settings.",
    additionalProperties: true,
    properties: {
      host: {
        type: "string",
        default: CONFIG_DEFAULTS.server.host,
        description: "Bind host. Overridden by the --host CLI option.",
      },
      port: {
        type: "integer",
        minimum: 1,
        maximum: 65535,
        default: CONFIG_DEFAULTS.server.port,
        description: "Bind port (1-65535). Overridden by the --port CLI option.",
      },
    },
  };
}

function authSchema(): JsonSchema {
  return {
    type: "object",
    description:
      "Downstream client authentication. MODELMADOGUCHI_API_KEYS (comma-separated) overrides api_keys.",
    additionalProperties: true,
    properties: {
      api_keys: {
        type: "array",
        description:
          "Accepted downstream API keys. Clients send Authorization: Bearer <key>. Required unless MODELMADOGUCHI_API_KEYS is set.",
        items: { type: "string" },
      },
    },
  };
}

function headersSchema(): JsonSchema {
  return {
    type: "object",
    description: "Extra headers sent to the upstream provider.",
    additionalProperties: { type: "string" },
  };
}

function baseUrlDescription(): string {
  const baseUrls = CONFIG_DEFAULTS.provider.baseUrls;
  return [
    "Upstream API base URL.",
    `Defaults: openai-chat/openai-responses ${baseUrls["openai-chat"]},`,
    `anthropic ${baseUrls.anthropic}, google ${baseUrls.google}.`,
  ].join(" ");
}

function providerCommonProperties(): Record<string, JsonSchema> {
  return {
    kind: {
      type: "string",
      enum: PROVIDER_KINDS,
      description: "Upstream wire format.",
    },
    base_url: {
      type: "string",
      minLength: 1,
      description: baseUrlDescription(),
    },
    api_key_env: {
      type: "string",
      description:
        "Environment variable holding the upstream API key. Omit for unauthenticated local servers.",
    },
    headers: headersSchema(),
    timeout_ms: {
      type: "number",
      exclusiveMinimum: 0,
      default: CONFIG_DEFAULTS.provider.timeoutMs,
      description: "Upstream request timeout in milliseconds.",
    },
    discover_models: {
      type: "boolean",
      default: CONFIG_DEFAULTS.provider.discoverModels,
      description: "Whether GET /v1/models may query this provider's /models endpoint.",
    },
  };
}

function providerKindSpecificProperties(): Record<string, JsonSchema> {
  return {
    max_tokens_field: {
      type: "string",
      enum: MAX_TOKENS_FIELDS,
      default: CONFIG_DEFAULTS.provider.maxTokensField,
      description:
        'openai-chat only. Output token limit field: "max_completion_tokens" (default) or "max_tokens" for older OpenAI-compatible servers.',
    },
    anthropic_version: {
      type: "string",
      default: CONFIG_DEFAULTS.provider.anthropicVersion,
      description: "anthropic only. Value sent in the anthropic-version header.",
    },
    send_sampling_params: {
      type: "boolean",
      default: CONFIG_DEFAULTS.provider.sendSamplingParams,
      description:
        "anthropic only. Whether to forward sampling parameters (temperature, top_p, top_k).",
    },
    default_max_tokens: {
      type: "integer",
      minimum: 0,
      default: CONFIG_DEFAULTS.provider.defaultMaxTokens,
      description:
        "anthropic only. max_tokens used when the downstream request does not specify one.",
    },
  };
}

function providerSchema(): JsonSchema {
  return {
    type: "object",
    description:
      "An upstream provider. Keys that do not apply to the provider kind are ignored with a warning.",
    additionalProperties: true,
    required: ["kind"],
    properties: {
      ...providerCommonProperties(),
      ...providerKindSpecificProperties(),
    },
  };
}

function modelSchema(): JsonSchema {
  return {
    type: "object",
    description: "A model alias definition.",
    additionalProperties: true,
    required: ["target"],
    properties: {
      target: {
        type: "string",
        minLength: 1,
        description:
          'Target in "provider/model" form. The provider must be defined under [providers].',
      },
    },
  };
}

function responsesSchema(): JsonSchema {
  return {
    type: "object",
    description: "In-memory state for the Responses API previous_response_id.",
    additionalProperties: true,
    properties: {
      ttl_seconds: {
        type: "integer",
        minimum: 1,
        default: CONFIG_DEFAULTS.responses.ttlSeconds,
        description: "Seconds a stored response is kept.",
      },
      max_entries: {
        type: "integer",
        minimum: 1,
        default: CONFIG_DEFAULTS.responses.maxEntries,
        description: "Maximum number of stored responses.",
      },
    },
  };
}

function discoverySchema(): JsonSchema {
  return {
    type: "object",
    description: "Upstream model discovery for GET /v1/models.",
    additionalProperties: true,
    properties: {
      enabled: {
        type: "boolean",
        default: CONFIG_DEFAULTS.discovery.enabled,
        description: "Whether upstream model discovery is enabled.",
      },
      ttl_seconds: {
        type: "integer",
        minimum: 0,
        default: CONFIG_DEFAULTS.discovery.ttlSeconds,
        description: "Per-provider discovery cache TTL in seconds. 0 disables caching.",
      },
      timeout_ms: {
        type: "number",
        exclusiveMinimum: 0,
        default: CONFIG_DEFAULTS.discovery.timeoutMs,
        description: "Timeout in milliseconds for each upstream model-list request.",
      },
    },
  };
}

function providersMapSchema(): JsonSchema {
  return {
    type: "object",
    description: "Upstream providers keyed by provider name (non-empty, no '/').",
    propertyNames: { type: "string", minLength: 1, pattern: "^[^/]+$" },
    additionalProperties: schemaRef("provider"),
  };
}

function modelsMapSchema(): JsonSchema {
  return {
    type: "object",
    description: 'Model aliases keyed by alias. An alias is usable as the request "model" value.',
    propertyNames: { type: "string", minLength: 1 },
    additionalProperties: schemaRef("model"),
  };
}

export function buildConfigSchema(): JsonSchema {
  return {
    $schema: JSON_SCHEMA_DIALECT,
    $id: SCHEMA_ID,
    $comment: "Generated by src/config/generate-schema.ts; do not edit by hand.",
    title: "ModelMadoguchi configuration",
    description:
      "Configuration schema for modelmadoguchi.toml. Unknown keys are ignored with a warning and do not prevent startup; invalid values for supported keys fail startup.",
    type: "object",
    additionalProperties: true,
    properties: {
      server: schemaRef("server"),
      auth: schemaRef("auth"),
      providers: providersMapSchema(),
      models: modelsMapSchema(),
      responses: schemaRef("responses"),
      discovery: schemaRef("discovery"),
    },
    $defs: {
      server: serverSchema(),
      auth: authSchema(),
      provider: providerSchema(),
      model: modelSchema(),
      responses: responsesSchema(),
      discovery: discoverySchema(),
    },
  };
}

function renderScalar(value: unknown): string {
  return JSON.stringify(value);
}

function renderArray(value: readonly unknown[], indent: number, maxWidth: number): string {
  const inlineItems = value.map((item) => renderJson(item, indent, maxWidth));
  const inline = `[${inlineItems.join(", ")}]`;
  if (!inline.includes("\n") && inline.length <= maxWidth) return inline;
  const childIndent = indent + 2;
  const itemWidth = Math.max(1, MAX_LINE_WIDTH - childIndent - 1);
  const lines = value.map(
    (item) => `${" ".repeat(childIndent)}${renderJson(item, childIndent, itemWidth)}`,
  );
  return `[\n${lines.join(",\n")}\n${" ".repeat(indent)}]`;
}

function renderObject(value: Record<string, unknown>, indent: number): string {
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  if (entries.length === 0) return "{}";
  const childIndent = indent + 2;
  const lines = entries.map(([key, entry]) => {
    const prefix = `${" ".repeat(childIndent)}${JSON.stringify(key)}: `;
    const valueWidth = Math.max(1, MAX_LINE_WIDTH - prefix.length - 1);
    return `${prefix}${renderJson(entry, childIndent, valueWidth)}`;
  });
  return `{\n${lines.join(",\n")}\n${" ".repeat(indent)}}`;
}

function renderJson(value: unknown, indent: number, maxWidth: number): string {
  if (Array.isArray(value)) return renderArray(value, indent, maxWidth);
  if (isRecord(value)) return renderObject(value, indent);
  return renderScalar(value);
}

export function renderConfigSchema(): string {
  return `${renderJson(buildConfigSchema(), 0, MAX_LINE_WIDTH)}\n`;
}
