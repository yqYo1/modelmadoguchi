import type { ProviderConfig } from "../config/schema";

export interface RouteTarget {
  providerName: string;
  provider: ProviderConfig;
  /** Upstream model id. */
  model: string;
}

export interface ResolvedTarget extends RouteTarget {
  apiKey?: string;
}
