import type { Config, ProviderConfig } from "../config/schema";
import { GatewayError, modelNotFound } from "../errors";
import type { ResolvedTarget, RouteTarget } from "./types";

function targetFromString(target: string, config: Config): RouteTarget {
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) throw modelNotFound(target);
  const providerName = target.slice(0, slash);
  const provider = config.providers[providerName];
  if (provider === undefined) throw modelNotFound(target);
  return { providerName, provider, model: target.slice(slash + 1) };
}

/**
 * Resolve a downstream model name to an ordered list of targets.
 *
 * The list currently contains only the primary target; it is shaped as an
 * array so fallback routing can append targets without changing callers.
 */
export function resolveModel(model: string, config: Config): RouteTarget[] {
  const requested = model.trim();
  if (requested.length === 0) throw modelNotFound(model);
  const alias = config.models[requested];
  if (alias !== undefined) return [targetFromString(alias.target, config)];
  const slash = requested.indexOf("/");
  if (slash > 0 && slash < requested.length - 1) {
    const providerName = requested.slice(0, slash);
    const provider = config.providers[providerName];
    if (provider !== undefined) {
      return [{ providerName, provider, model: requested.slice(slash + 1) }];
    }
  }
  throw modelNotFound(model);
}

export function resolveApiKey(
  provider: ProviderConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (provider.apiKeyEnv === undefined) return undefined;
  const value = env[provider.apiKeyEnv];
  if (value === undefined || value.length === 0) {
    throw new GatewayError({
      status: 500,
      message: `Upstream API key is not configured: environment variable ${provider.apiKeyEnv} for provider "${provider.name}"`,
      type: "server_error",
      code: "upstream_api_key_missing",
    });
  }
  return value;
}

export function createResolvedTarget(
  route: RouteTarget,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedTarget {
  const apiKey = resolveApiKey(route.provider, env);
  const target: ResolvedTarget = { ...route };
  if (apiKey !== undefined) target.apiKey = apiKey;
  return target;
}

export function missingApiKeyWarnings(
  config: Config,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const warnings: string[] = [];
  for (const provider of Object.values(config.providers)) {
    if (provider.apiKeyEnv === undefined) continue;
    const value = env[provider.apiKeyEnv];
    if (value === undefined || value.length === 0) {
      warnings.push(
        `Provider "${provider.name}" expects API key in ${provider.apiKeyEnv}, but it is not set.`,
      );
    }
  }
  return warnings;
}

/**
 * Model ids advertised by GET /v1/models: configured aliases, their direct
 * targets, then upstream-discovered ids. Order is preserved and duplicates are
 * removed.
 */
export function listModelIds(config: Config, discovered: readonly string[] = []): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const alias of Object.keys(config.models)) add(alias);
  for (const model of Object.values(config.models)) add(model.target);
  for (const id of discovered) add(id);
  return ids;
}
