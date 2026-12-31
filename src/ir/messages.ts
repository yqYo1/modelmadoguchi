import { textOf } from "./content";
import type { IRMessage } from "./types";

/**
 * Collect the system prompt from Responses `instructions` plus every
 * `system` message, in order. Providers with a single top-level system
 * field (Anthropic, Gemini) use this; Chat/Responses keep the messages.
 */
export function collectSystemText(
  instructions: string | undefined,
  messages: readonly IRMessage[],
): string {
  const parts: string[] = [];
  if (instructions !== undefined && instructions.length > 0) parts.push(instructions);
  for (const message of messages) {
    if (message.role !== "system") continue;
    const text = textOf(message.content);
    if (text.length > 0) parts.push(text);
  }
  return parts.join("\n\n");
}

export function nonSystemMessages(messages: readonly IRMessage[]): IRMessage[] {
  return messages.filter((message) => message.role !== "system");
}
