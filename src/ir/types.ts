import type { GatewayError } from "../errors";

/**
 * Provider-agnostic request/response model.
 *
 * Everything that enters the proxy is translated into these types and
 * everything that leaves it is translated out of them. Adapters must not
 * leak provider wire types into the rest of the codebase.
 */

export type IRRole = "system" | "user" | "assistant" | "tool";

/**
 * Opaque, provider-bound state that must be round-tripped verbatim when a
 * conversation goes back to the provider that produced it (thinking
 * signatures, encrypted reasoning, thought signatures, ...).
 */
export interface IROpaqueState {
  anthropic?: {
    signature?: string;
    redactedData?: string;
  };
  openaiResponses?: {
    itemId?: string;
    encryptedContent?: string;
  };
  google?: {
    thoughtSignature?: string;
  };
}

export interface IRTextPart {
  type: "text";
  text: string;
}

export interface IRImagePart {
  type: "image";
  /** HTTP(S) URL or a `data:<media-type>;base64,<data>` URL. */
  url: string;
  detail?: string;
}

export interface IRReasoningPart {
  type: "reasoning";
  text: string;
  opaque?: IROpaqueState;
}

export interface IRToolCallPart {
  type: "tool_call";
  id: string;
  name: string;
  /** JSON string, as sent by OpenAI. Adapters convert to/from objects. */
  arguments: string;
}

export type IRResultContentPart = IRTextPart | IRImagePart;

export interface IRToolResultPart {
  type: "tool_result";
  toolCallId: string;
  name?: string;
  content: IRResultContentPart[];
  isError?: boolean;
}

export type IRContentPart =
  | IRTextPart
  | IRImagePart
  | IRReasoningPart
  | IRToolCallPart
  | IRToolResultPart;

export interface IRMessage {
  role: IRRole;
  content: IRContentPart[];
}

export interface IRTool {
  name: string;
  description?: string;
  /** JSON Schema object. */
  parameters?: Record<string, unknown>;
  strict?: boolean;
}

export type IRToolChoice =
  | { type: "auto" }
  | { type: "none" }
  | { type: "required" }
  | { type: "tool"; name: string };

export type IRResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | {
      type: "json_schema";
      name?: string;
      description?: string;
      schema?: Record<string, unknown>;
      strict?: boolean;
    };

export interface IRReasoningConfig {
  /** OpenAI-style effort; adapters map it to the provider's control. */
  effort?: string;
  summary?: string;
  budgetTokens?: number;
}

export interface IRRequest {
  /** Upstream model id (after routing). */
  model: string;
  /**
   * OpenAI Responses `instructions`. Kept separate from `messages` because
   * the Responses API does not carry instructions across `previous_response_id`.
   */
  instructions?: string;
  /** Includes system messages from Chat/Responses input items. */
  messages: IRMessage[];
  tools?: IRTool[];
  toolChoice?: IRToolChoice;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stop?: string[];
  responseFormat?: IRResponseFormat;
  reasoning?: IRReasoningConfig;
  parallelToolCalls?: boolean;
}

export type IRFinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "other";

export interface IRUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface IRResponse {
  id?: string;
  model?: string;
  /** Ordered output parts: reasoning, text and tool calls. */
  content: IRContentPart[];
  finishReason: IRFinishReason;
  usage?: IRUsage;
}

export interface IREmbeddingRequest {
  input: string[];
  dimensions?: number;
}

export interface IREmbeddingResponse {
  /** One vector per input, in input order. */
  embeddings: number[][];
  usage?: {
    promptTokens?: number;
    totalTokens?: number;
  };
}

export type IRStreamEvent =
  | { type: "start"; id?: string; model?: string }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_start"; index: number; id: string; name: string }
  | { type: "tool_call_delta"; index: number; argumentsDelta: string }
  | { type: "tool_call_end"; index: number }
  | { type: "usage"; usage: IRUsage }
  | { type: "finish"; finishReason: IRFinishReason; usage?: IRUsage }
  | { type: "error"; error: GatewayError };
