import type { ProviderKind } from "../config/schema";
import type { GatewayError } from "../errors";
import type {
  IREmbeddingRequest,
  IREmbeddingResponse,
  IRRequest,
  IRResponse,
  IRStreamEvent,
} from "../ir/types";
import type { ResolvedTarget } from "../routing/types";

export interface UpstreamRequest {
  method?: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface UpstreamModelsPage {
  models: string[];
  /** Opaque cursor for the next page; undefined when this is the last page. */
  nextPageToken?: string;
}

export interface UpstreamAdapter {
  readonly kind: ProviderKind;
  buildRequest(
    target: ResolvedTarget,
    request: IRRequest,
    options: { stream: boolean },
  ): UpstreamRequest;
  parseResponse(json: unknown, target: ResolvedTarget): IRResponse;
  parseStream(
    stream: ReadableStream<Uint8Array>,
    target: ResolvedTarget,
  ): AsyncIterable<IRStreamEvent>;
  parseError(status: number, json: unknown, rawText: string): GatewayError;
  buildEmbeddingRequest?(target: ResolvedTarget, request: IREmbeddingRequest): UpstreamRequest;
  parseEmbeddingResponse?(json: unknown, request: IREmbeddingRequest): IREmbeddingResponse;
  buildModelsRequest?(target: ResolvedTarget, pageToken?: string): UpstreamRequest;
  parseModelsResponse?(json: unknown): UpstreamModelsPage;
}
