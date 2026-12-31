export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

interface SseLine {
  field: string;
  value: string;
}

function parseSseLine(rawLine: string): SseLine | undefined {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (line.length === 0 || line.startsWith(":")) return undefined;
  const colon = line.indexOf(":");
  const field = colon === -1 ? line : line.slice(0, colon);
  let value = colon === -1 ? "" : line.slice(colon + 1);
  if (value.startsWith(" ")) value = value.slice(1);
  return { field, value };
}

/**
 * Incrementally parse a Server-Sent Events byte stream.
 *
 * Handles chunk boundaries, CRLF, multi-line `data:` fields, comments and a
 * final event without a trailing blank line.
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent, void, void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const dispatch = (): SseEvent | undefined => {
    const name = eventName;
    const id = eventId;
    const lines = dataLines;
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    if (lines.length === 0) return undefined;
    const event: SseEvent = { data: lines.join("\n") };
    if (name !== undefined) event.event = name;
    if (id !== undefined) event.id = id;
    return event;
  };

  const consumeLine = (rawLine: string): SseEvent | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") return dispatch();
    const parsed = parseSseLine(rawLine);
    if (parsed === undefined) return undefined;
    if (parsed.field === "event") eventName = parsed.value;
    else if (parsed.field === "data") dataLines.push(parsed.value);
    else if (parsed.field === "id") eventId = parsed.value;
    return undefined;
  };

  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const event = consumeLine(line);
        if (event !== undefined) yield event;
        newlineIndex = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const event = consumeLine(buffer);
      if (event !== undefined) yield event;
    }
    const tail = dispatch();
    if (tail !== undefined) yield tail;
  } finally {
    reader.releaseLock();
  }
}

/** Encode a single SSE frame. Multi-line payloads become multiple `data:` lines. */
export function formatSseData(data: string, event?: string): string {
  const dataLines = data
    .split("\n")
    .map((line) => `data: ${line}`)
    .join("\n");
  const eventLine = event === undefined ? "" : `event: ${event}\n`;
  return `${eventLine}${dataLines}\n\n`;
}
