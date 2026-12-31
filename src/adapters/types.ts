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
  url: string;
  headers: Record<string, string>;
  body: string;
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
}
