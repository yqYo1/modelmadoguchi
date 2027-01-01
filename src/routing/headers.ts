import type {
  Config,
  HeaderRuleConfig,
  ProviderConfig,
  ProviderKind,
  RequestHeadersConfig,
  WireProviderKind,
} from "../config/schema";
import { deleteHeader, mergeHeaders, setHeader } from "../util/headers";

/**
 * Headers that are never forwarded from the downstream request automatically:
 * auth, cookies, hop-by-hop headers, and body/encoding/accept headers that the
 * proxy or adapter manages.
 */
export const RESERVED_FORWARD_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  "content-type",
  "content-encoding",
  "accept",
  "accept-encoding",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

export interface HeaderRuleContext {
  requestedModel: string;
  upstreamModel: string;
  providerName: string;
  providerKind: ProviderKind;
  upstreamKind: WireProviderKind;
  requestHeaders: Headers;
}

export interface BuildUpstreamHeadersOptions {
  config: Config;
  provider: ProviderConfig;
  requestedModel: string;
  upstreamModel: string;
  upstreamKind: WireProviderKind;
  requestHeaders: Headers;
}

export function isReservedForwardHeader(name: string): boolean {
  return RESERVED_FORWARD_HEADERS.has(name.trim().toLowerCase());
}

/** Collect downstream request headers that are safe to forward automatically. */
export function collectForwardedHeaders(
  requestHeaders: Headers,
  settings: RequestHeadersConfig,
): Record<string, string> {
  if (!settings.forward) return {};
  const excluded = new Set(settings.exclude.map((name) => name.trim().toLowerCase()));
  const result: Record<string, string> = {};
  requestHeaders.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (isReservedForwardHeader(lower) || excluded.has(lower)) return;
    result[lower] = value;
  });
  return result;
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** Match an exact string or a `*` wildcard pattern. */
export function matchesPattern(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value;
  const expression = pattern.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${expression}$`).test(value);
}

function matchesAny(patterns: readonly string[] | undefined, value: string): boolean {
  if (patterns === undefined || patterns.length === 0) return true;
  return patterns.some((pattern) => matchesPattern(pattern, value));
}

function headerConditionsMatch(rule: HeaderRuleConfig, requestHeaders: Headers): boolean {
  if (rule.requestHeaders !== undefined) {
    for (const [name, pattern] of Object.entries(rule.requestHeaders)) {
      const value = requestHeaders.get(name.trim());
      if (value === null || !matchesPattern(pattern, value)) return false;
    }
  }
  if (rule.headerExists?.some((name) => !requestHeaders.has(name.trim()))) return false;
  if (rule.headerAbsent?.some((name) => requestHeaders.has(name.trim()))) return false;
  return true;
}

/** Whether every specified condition on a header rule matches the request. */
export function headerRuleMatches(rule: HeaderRuleConfig, context: HeaderRuleContext): boolean {
  if (!matchesAny(rule.models, context.requestedModel)) return false;
  if (!matchesAny(rule.upstreamModels, context.upstreamModel)) return false;
  if (!matchesAny(rule.providers, context.providerName)) return false;
  if (!matchesAny(rule.providerKinds, context.providerKind)) return false;
  if (!matchesAny(rule.upstreamKinds, context.upstreamKind)) return false;
  return headerConditionsMatch(rule, context.requestHeaders);
}

/** Replace `{header:NAME}` placeholders with downstream request header values. */
export function interpolateHeaderValue(value: string, requestHeaders: Headers): string {
  return value.replace(
    /\{header:([^{}]+)\}/g,
    (_match: string, name: string) => requestHeaders.get(name.trim()) ?? "",
  );
}

/** Apply matching header rules in order: remove first, then set. */
export function applyHeaderRules(
  headers: Readonly<Record<string, string>>,
  rules: readonly HeaderRuleConfig[],
  context: HeaderRuleContext,
): Record<string, string> {
  const result: Record<string, string> = { ...headers };
  for (const rule of rules) {
    if (!headerRuleMatches(rule, context)) continue;
    if (rule.remove !== undefined) {
      for (const name of rule.remove) deleteHeader(result, name);
    }
    if (rule.set !== undefined) {
      for (const [name, value] of Object.entries(rule.set)) {
        setHeader(result, name, interpolateHeaderValue(value, context.requestHeaders));
      }
    }
  }
  return result;
}

/**
 * Build the base upstream headers for a request: forwarded downstream headers,
 * then provider `headers`, then matching conditional rules. Adapter auth and
 * content negotiation headers (and auto-provider Bearer auth) are added
 * afterwards.
 */
export function buildUpstreamRequestHeaders(
  options: BuildUpstreamHeadersOptions,
): Record<string, string> {
  const settings = options.config.requestHeaders;
  const rules = options.config.headerRules;
  const forwarded = collectForwardedHeaders(options.requestHeaders, settings);
  const base = mergeHeaders(forwarded, options.provider.headers);
  const context: HeaderRuleContext = {
    requestedModel: options.requestedModel,
    upstreamModel: options.upstreamModel,
    providerName: options.provider.name,
    providerKind: options.provider.kind,
    upstreamKind: options.upstreamKind,
    requestHeaders: options.requestHeaders,
  };
  return applyHeaderRules(base, rules, context);
}
