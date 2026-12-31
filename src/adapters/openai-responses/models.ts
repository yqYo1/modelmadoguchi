import type { ResolvedTarget } from "../../routing/types";
import { getArray, getBoolean, getString, isRecord } from "../../util/json";
import type { UpstreamModelsPage, UpstreamRequest } from "../types";
import { buildOpenAIHeaders, openAIEndpoint } from "./http";

/** Build an OpenAI-compatible model list request (`GET {baseUrl}/models`). */
export function buildOpenAIModelsRequest(
  target: ResolvedTarget,
  pageToken?: string,
): UpstreamRequest {
  const baseUrl = openAIEndpoint(target.provider.baseUrl, "/models");
  const url =
    pageToken === undefined || pageToken.length === 0
      ? baseUrl
      : `${baseUrl}?${new URLSearchParams({ after: pageToken }).toString()}`;
  return {
    method: "GET",
    url,
    headers: buildOpenAIHeaders(target, false),
    body: "",
  };
}

/** Parse an OpenAI-compatible model list response (`data[].id`). */
export function parseOpenAIModelsResponse(json: unknown): UpstreamModelsPage {
  if (!isRecord(json)) return { models: [] };
  const data = getArray(json, "data");
  if (data === undefined) return { models: [] };
  const models: string[] = [];
  for (const entry of data) {
    if (!isRecord(entry)) continue;
    const id = getString(entry, "id");
    if (id === undefined) continue;
    const trimmed = id.trim();
    if (trimmed.length > 0) models.push(trimmed);
  }
  const page: UpstreamModelsPage = { models };
  const lastId = getString(json, "last_id");
  if (getBoolean(json, "has_more") === true && lastId !== undefined && lastId.length > 0) {
    page.nextPageToken = lastId;
  }
  return page;
}
