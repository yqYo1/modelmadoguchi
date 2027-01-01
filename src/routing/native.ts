import type { Config } from "../config/schema";
import { GatewayError, badRequest, modelNotFound } from "../errors";
import { type CatalogOperation, type ModelCatalog, selectNativeRoute } from "./catalog";
import { createResolvedTarget, resolveModel } from "./resolve";
import type { ResolvedTarget } from "./types";

export interface ResolveModelTargetOptions {
  model: string;
  config: Config;
  env: Readonly<Record<string, string | undefined>>;
  catalog: ModelCatalog;
  operation: CatalogOperation;
}

function withBearerAuth(
  headers: Readonly<Record<string, string>>,
  apiKey: string | undefined,
): Record<string, string> {
  if (apiKey === undefined || apiKey.length === 0) return { ...headers };
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "authorization") result[key] = value;
  }
  result.Authorization = `Bearer ${apiKey}`;
  return result;
}

/**
 * Resolve a downstream model name to a concrete upstream target. Regular
 * providers use their configured kind and base URL. `auto` providers consult
 * the model catalog and resolve the model's native adapter kind and base URL.
 */
export async function resolveModelTarget(
  options: ResolveModelTargetOptions,
): Promise<ResolvedTarget> {
  const targets = resolveModel(options.model, options.config);
  const primary = targets[0];
  if (primary === undefined) throw modelNotFound(options.model);
  if (primary.provider.kind !== "auto") return createResolvedTarget(primary, options.env);
  const resolved = createResolvedTarget(primary, options.env);
  const entry = await options.catalog.lookup(primary.provider, primary.model);
  if (entry === undefined) throw modelNotFound(options.model);
  if (Object.keys(entry.protocols).length === 0) {
    throw new GatewayError({
      status: 503,
      message: `Model '${options.model}' has no native API metadata in the catalog for provider '${primary.providerName}'.`,
      type: "server_error",
      code: "catalog_metadata_unavailable",
    });
  }
  const route = selectNativeRoute(entry, options.operation);
  if (route === undefined) {
    throw badRequest(
      `Model '${options.model}' does not support ${options.operation} requests through provider '${primary.providerName}'.`,
      "unsupported_model_operation",
    );
  }
  return {
    ...resolved,
    provider: {
      ...resolved.provider,
      kind: route.kind,
      baseUrl: route.baseUrl,
      headers: withBearerAuth(resolved.provider.headers, resolved.apiKey),
    },
  };
}
