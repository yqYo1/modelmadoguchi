import type { ResolvedTarget } from "../../routing/types";
import { getArray, getBoolean, getString, isRecord } from "../../util/json";
import type { UpstreamModelsPage, UpstreamRequest } from "../types";
import { buildAnthropicHeaders } from "./request";

const MODELS_PAGE_LIMIT = "1000";

/** Build an Anthropic model list request (`GET {baseUrl}/models?limit=1000`). */
export function buildAnthropicModelsRequest(
  target: ResolvedTarget,
  pageToken?: string,
): UpstreamRequest {
  const baseUrl = target.provider.baseUrl.replace(/\/+$/, "");
  const query = new URLSearchParams({ limit: MODELS_PAGE_LIMIT });
  if (pageToken !== undefined && pageToken.length > 0) query.set("after_id", pageToken);
  return {
    method: "GET",
    url: `${baseUrl}/models?${query.toString()}`,
    headers: buildAnthropicHeaders(target, false),
    body: "",
  };
}

/** Parse an Anthropic model list response, including `has_more` pagination. */
export function parseAnthropicModelsResponse(json: unknown): UpstreamModelsPage {
  if (!isRecord(json)) return { models: [] };
  const data = getArray(json, "data");
  const models: string[] = [];
  if (data !== undefined) {
    for (const entry of data) {
      if (!isRecord(entry)) continue;
      const id = getString(entry, "id");
      if (id === undefined) continue;
      const trimmed = id.trim();
      if (trimmed.length > 0) models.push(trimmed);
    }
  }
  const page: UpstreamModelsPage = { models };
  const lastId = getString(json, "last_id");
  if (getBoolean(json, "has_more") === true && lastId !== undefined && lastId.length > 0) {
    page.nextPageToken = lastId;
  }
  return page;
}
