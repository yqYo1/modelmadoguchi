import type { ProviderKind } from "../config/schema";
import { anthropicAdapter } from "./anthropic";
import { googleAdapter } from "./google";
import { openAIChatAdapter } from "./openai-chat";
import { openAIResponsesAdapter } from "./openai-responses";
import type { UpstreamAdapter } from "./types";

const ADAPTERS: Readonly<Record<ProviderKind, UpstreamAdapter>> = {
  "openai-chat": openAIChatAdapter,
  "openai-responses": openAIResponsesAdapter,
  anthropic: anthropicAdapter,
  google: googleAdapter,
};

export function getAdapter(kind: ProviderKind): UpstreamAdapter {
  return ADAPTERS[kind];
}
