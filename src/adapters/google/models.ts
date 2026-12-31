import type { ResolvedTarget } from "../../routing/types";
import { getArray, getString, isRecord } from "../../util/json";
import type { UpstreamModelsPage, UpstreamRequest } from "../types";
import { buildGoogleHeaders, normalizeGoogleModelId } from "./request";

const MODELS_PAGE_SIZE = "1000";
const USABLE_METHODS: ReadonlySet<string> = new Set([
  "generateContent",
  "streamGenerateContent",
  "embedContent",
  "batchEmbedContents",
]);

function isUsableModel(entry: Record<string, unknown>): boolean {
  const methods = getArray(entry, "supportedGenerationMethods");
  if (methods === undefined) return true;
  return methods.some((method) => typeof method === "string" && USABLE_METHODS.has(method));
}

/** Build a Gemini model list request (`GET {baseUrl}/models?pageSize=1000`). */
export function buildGoogleModelsRequest(
  target: ResolvedTarget,
  pageToken?: string,
): UpstreamRequest {
  const baseUrl = target.provider.baseUrl.replace(/\/+$/, "");
  const query = new URLSearchParams({ pageSize: MODELS_PAGE_SIZE });
  if (pageToken !== undefined && pageToken.length > 0) query.set("pageToken", pageToken);
  return {
    method: "GET",
    url: `${baseUrl}/models?${query.toString()}`,
    headers: buildGoogleHeaders(target, false),
    body: "",
  };
}

function collectGoogleModels(rawModels: readonly unknown[] | undefined): string[] {
  const models: string[] = [];
  if (rawModels === undefined) return models;
  for (const entry of rawModels) {
    if (!isRecord(entry)) continue;
    const name = getString(entry, "name");
    if (name === undefined || !isUsableModel(entry)) continue;
    const normalized = normalizeGoogleModelId(name.trim()).trim();
    if (normalized.length > 0) models.push(normalized);
  }
  return models;
}

/** Parse a Gemini model list response, stripping the `models/` name prefix. */
export function parseGoogleModelsResponse(json: unknown): UpstreamModelsPage {
  if (!isRecord(json)) return { models: [] };
  const models = collectGoogleModels(getArray(json, "models"));
  const page: UpstreamModelsPage = { models };
  const nextPageToken = getString(json, "nextPageToken");
  if (nextPageToken !== undefined && nextPageToken.length > 0) {
    page.nextPageToken = nextPageToken;
  }
  return page;
}
