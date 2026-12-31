const encoder = new TextEncoder();

/** Build a ReadableStream from string or byte chunks, closing immediately. */
export function streamFromChunks(
  chunks: readonly (string | Uint8Array)[],
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

/** Read a ReadableStream<Uint8Array> to a string. */
export async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text();
}

/** Collect every value from an async iterable into an array. */
export async function collectEvents<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

/** Split a string into one-chunk-per-character pieces to stress stream parsing. */
export function characterChunks(text: string): string[] {
  return [...text];
}

/** Turn a fixed array of events into an async iterable, like a parsed upstream stream. */
export async function* iterateEvents<T>(events: readonly T[]): AsyncGenerator<T, void, void> {
  for (const event of events) {
    yield event;
  }
}
