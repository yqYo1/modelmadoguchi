import type { ProviderConfig, ProviderKind } from "../../src/config/schema";
import type { ResolvedTarget } from "../../src/routing/types";
import { isRecord } from "../../src/util/json";

export interface TargetOptions {
  baseUrl?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  anthropicVersion?: string;
  sendSamplingParams?: boolean;
  defaultMaxTokens?: number;
  timeoutMs?: number;
}

/** Build a ResolvedTarget without going through config parsing. */
export function makeTarget(
  kind: ProviderKind,
  model = "test-model",
  options: TargetOptions = {},
): ResolvedTarget {
  const provider: ProviderConfig = {
    name: "test",
    kind,
    baseUrl: options.baseUrl ?? "https://upstream.example/v1",
    headers: options.headers ?? {},
    timeoutMs: options.timeoutMs ?? 5000,
    maxTokensField: options.maxTokensField ?? "max_completion_tokens",
    anthropicVersion: options.anthropicVersion ?? "2023-06-01",
    sendSamplingParams: options.sendSamplingParams ?? true,
    defaultMaxTokens: options.defaultMaxTokens ?? 8192,
  };
  if (options.apiKeyEnv !== undefined) provider.apiKeyEnv = options.apiKeyEnv;
  const target: ResolvedTarget = { providerName: "test", provider, model };
  if (options.apiKey !== undefined) target.apiKey = options.apiKey;
  return target;
}

/** Parse a JSON request body, failing loudly when it is not a JSON object. */
export function jsonBody(body: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(body);
  if (!isRecord(parsed)) throw new Error(`request body is not a JSON object: ${body}`);
  return parsed;
}
