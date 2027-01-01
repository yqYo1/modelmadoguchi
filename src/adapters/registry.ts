import type { ProviderKind, WireProviderKind } from "../config/schema";
import { anthropicAdapter } from "./anthropic";
import { googleAdapter } from "./google";
import { openAIChatAdapter } from "./openai-chat";
import { openAIResponsesAdapter } from "./openai-responses";
import type { UpstreamAdapter } from "./types";

const ADAPTERS: Readonly<Record<WireProviderKind, UpstreamAdapter>> = {
  "openai-chat": openAIChatAdapter,
  "openai-responses": openAIResponsesAdapter,
  anthropic: anthropicAdapter,
  google: googleAdapter,
};

export function getAdapter(kind: ProviderKind): UpstreamAdapter {
  if (kind === "auto") {
    throw new Error('internal: provider kind "auto" must be resolved before adapter lookup');
  }
  return ADAPTERS[kind];
}
