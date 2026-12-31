import { parseJson } from "../../src/util/json";

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  headers: Headers;
  rawBody: string;
  body: unknown;
}

export type MockHandler = (request: RecordedRequest) => Response | Promise<Response>;

export interface MockServer {
  url: string;
  requests: RecordedRequest[];
  stop(): void;
}

/** Start a local Bun.serve mock upstream on an ephemeral port. */
export function startMockServer(handler: MockHandler): MockServer {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const rawBody = await request.text();
      const url = new URL(request.url);
      const recorded: RecordedRequest = {
        method: request.method,
        path: url.pathname,
        query: url.search,
        headers: request.headers,
        rawBody,
        body: parseJson(rawBody),
      };
      requests.push(recorded);
      return await handler(recorded);
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return {
    url,
    requests,
    stop() {
      void server.stop(true);
    },
  };
}

/** Build a JSON Response. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Build an SSE Response from pre-encoded frames. */
export function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** Encode one SSE `data:` frame (optionally named). */
export function sseFrame(data: string, event?: string): string {
  const payload = data
    .split("\n")
    .map((line) => `data: ${line}`)
    .join("\n");
  return event === undefined ? `${payload}\n\n` : `event: ${event}\n${payload}\n\n`;
}

/** Sleep helper for timeout tests. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
