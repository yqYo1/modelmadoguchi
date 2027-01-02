import type { ProviderConfig, UsageSourceId } from "../config/schema";
import { fetchDeepSeekUsage, fetchMoonshotUsage } from "./balances";
import { fetchOpenCodeConsoleUsage } from "./opencode-console";
import { fetchOpenCodeGoUsage } from "./opencode-go";
import { fetchOpenRouterUsage } from "./openrouter";
import type { NormalizedUsage, UsageFetchContext } from "./types";
import { isHost, parseUrl } from "./util";

export type UsageFetcher = (context: UsageFetchContext) => Promise<NormalizedUsage>;

const FETCHERS: Readonly<Record<UsageSourceId, UsageFetcher>> = {
  "opencode-go": fetchOpenCodeGoUsage,
  "opencode-console": fetchOpenCodeConsoleUsage,
  openrouter: fetchOpenRouterUsage,
  deepseek: fetchDeepSeekUsage,
  moonshot: fetchMoonshotUsage,
};

export async function fetchSourceUsage(
  source: UsageSourceId,
  context: UsageFetchContext,
): Promise<NormalizedUsage> {
  return await FETCHERS[source](context);
}

function isOpenCodeGoPath(path: string): boolean {
  return (
    path === "/inference/go" ||
    path.startsWith("/inference/go/") ||
    path === "/zen/go" ||
    path.startsWith("/zen/go/")
  );
}

function isOpenCodeConsolePath(path: string): boolean {
  return path === "/console/api" || path.startsWith("/console/api/");
}

function isAutoGoPath(path: string): boolean {
  return path === "/go" || path.startsWith("/go/");
}

function detectByHost(host: string, path: string): UsageSourceId | undefined {
  if (isHost(host, "opencode.ai")) {
    if (isOpenCodeGoPath(path)) return "opencode-go";
    if (isOpenCodeConsolePath(path)) return "opencode-console";
    return undefined;
  }
  if (isHost(host, "openrouter.ai")) return "openrouter";
  if (isHost(host, "deepseek.com")) return "deepseek";
  if (isHost(host, "moonshot.ai") || isHost(host, "moonshot.cn")) return "moonshot";
  return undefined;
}

function detectAutoPath(path: string): UsageSourceId | undefined {
  if (isOpenCodeConsolePath(path)) return "opencode-console";
  if (isAutoGoPath(path)) return "opencode-go";
  return undefined;
}

/**
 * Choose the upstream usage API for a provider. Explicit `usage_api` values
 * override detection; "auto" recognizes OpenCode Go/Console, OpenRouter,
 * DeepSeek, and Moonshot by base URL host and path.
 */
export function detectUsageSource(provider: ProviderConfig): UsageSourceId | undefined {
  const explicit = provider.usageApi ?? "auto";
  if (explicit === "none") return undefined;
  if (explicit !== "auto") return explicit;
  const url = parseUrl(provider.baseUrl);
  if (url === undefined) return undefined;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.replace(/\/+$/, "");
  const byHost = detectByHost(host, path);
  if (byHost !== undefined) return byHost;
  if (provider.kind === "auto") return detectAutoPath(path);
  return undefined;
}
