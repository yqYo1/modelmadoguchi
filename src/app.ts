import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { getAdapter } from "./adapters/registry";
import type { Config } from "./config/schema";
import { formatChatResponse } from "./downstream/chat/response";
import { parseChatRequest } from "./downstream/chat/request";
import { createChatStream } from "./downstream/chat/stream";
import { formatEmbeddingsResponse, parseEmbeddingsRequest } from "./downstream/embeddings";
import { formatModelsResponse } from "./downstream/models";
import { formatResponsesResponse } from "./downstream/responses/response";
import { parseResponsesRequest } from "./downstream/responses/request";
import { createResponsesStream } from "./downstream/responses/stream";
import { formatUsageResponse, parseUsageRange } from "./downstream/usage";
import { GatewayError, badRequest, toGatewayError, unauthorized } from "./errors";
import { createResponseAccumulator, responseToAssistantMessage } from "./ir/accumulate";
import type { IRRequest, IRStreamEvent } from "./ir/types";
import { ResponseStore } from "./responses/store";
import { type CatalogOperation, ModelCatalog } from "./routing/catalog";
import { ModelDiscovery } from "./routing/discovery";
import { resolveModelTarget } from "./routing/native";
import { listModelIds } from "./routing/resolve";
import type { ResolvedTarget } from "./routing/types";
import { createLogger, type Logger } from "./server/log";
import { errorResponse, jsonResponse, sseResponse } from "./server/response";
import { readUpstreamJson, sendUpstream } from "./server/upstream";
import { UsageService } from "./usage/service";
import { newId } from "./util/id";
import { parseJson } from "./util/json";

export interface AppOptions {
  config: Config;
  env?: Readonly<Record<string, string | undefined>>;
  store?: ResponseStore;
  now?: () => number;
  logger?: Logger;
}

interface Deps {
  config: Config;
  env: Readonly<Record<string, string | undefined>>;
  store: ResponseStore;
  discovery: ModelDiscovery;
  catalog: ModelCatalog;
  usage: UsageService;
  now: () => number;
  logger: Logger;
}

function safeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  return timingSafeEqual(aBytes, bBytes);
}

function authorize(
  header: string | undefined,
  apiKeys: readonly string[],
): GatewayError | undefined {
  if (header === undefined) {
    return unauthorized("Missing Authorization header. Provide 'Authorization: Bearer <key>'.");
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (match === null) {
    return unauthorized("Invalid Authorization header. Expected 'Authorization: Bearer <key>'.");
  }
  const provided = match[1] ?? "";
  if (!apiKeys.some((key) => safeEqual(key, provided))) {
    return unauthorized("Incorrect API key provided.");
  }
  return undefined;
}

async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length === 0) throw badRequest("Request body must be JSON.");
  const parsed = parseJson(text);
  if (parsed === undefined) throw badRequest("Request body must be valid JSON.");
  return parsed;
}

async function resolveTarget(
  model: string,
  deps: Deps,
  operation: CatalogOperation,
): Promise<ResolvedTarget> {
  return resolveModelTarget({
    model,
    config: deps.config,
    env: deps.env,
    catalog: deps.catalog,
    operation,
  });
}

function nowSeconds(deps: Deps): number {
  return Math.floor(deps.now() / 1000);
}

async function streamBody(
  response: Response,
  target: ResolvedTarget,
): Promise<ReadableStream<Uint8Array>> {
  if (response.body === null) {
    throw new GatewayError({
      status: 502,
      message: `Upstream provider "${target.providerName}" returned an empty streaming body`,
      type: "server_error",
      code: "upstream_empty_body",
    });
  }
  return response.body;
}

async function handleChat(c: Context, deps: Deps): Promise<Response> {
  const parsed = parseChatRequest(await readJsonBody(c.req.raw));
  const target = await resolveTarget(parsed.request.model, deps, "chat");
  const ir: IRRequest = { ...parsed.request, model: target.model };
  const adapter = getAdapter(target.provider.kind);
  const upstream = adapter.buildRequest(target, ir, { stream: parsed.stream });
  const handle = await sendUpstream(adapter, target, upstream, {
    signal: c.req.raw.signal,
    timeoutMs: target.provider.timeoutMs,
  });
  if (parsed.stream) {
    handle.cleanup();
    const body = await streamBody(handle.response, target);
    const events = adapter.parseStream(body, target);
    const stream = createChatStream(events, {
      id: newId("chatcmpl-"),
      created: nowSeconds(deps),
      model: parsed.request.model,
      includeUsage: parsed.includeUsage,
    });
    return sseResponse(stream);
  }
  const json = await readUpstreamJson(handle, target);
  const response = adapter.parseResponse(json, target);
  return jsonResponse(
    formatChatResponse(response, {
      id: newId("chatcmpl-"),
      created: nowSeconds(deps),
      model: parsed.request.model,
    }),
  );
}

interface ResponsesStreamState {
  responseId: string;
  conversation: IRRequest["messages"];
  store: boolean;
  errorSeen: boolean;
}

async function* responsesEvents(
  events: AsyncIterable<IRStreamEvent>,
  accumulator: ReturnType<typeof createResponseAccumulator>,
  deps: Deps,
  state: ResponsesStreamState,
): AsyncGenerator<IRStreamEvent> {
  for await (const event of events) {
    if (event.type === "error") state.errorSeen = true;
    accumulator.push(event);
    if (event.type === "finish" && state.store && !state.errorSeen) {
      const output = accumulator.toResponse();
      const assistant = responseToAssistantMessage(output);
      deps.store.set(state.responseId, [...state.conversation, assistant]);
    }
    yield event;
  }
}

async function handleResponses(c: Context, deps: Deps): Promise<Response> {
  const parsed = parseResponsesRequest(await readJsonBody(c.req.raw));
  const target = await resolveTarget(parsed.request.model, deps, "chat");
  const previous =
    parsed.previousResponseId === undefined ? undefined : deps.store.get(parsed.previousResponseId);
  if (parsed.previousResponseId !== undefined && previous === undefined) {
    throw new GatewayError({
      status: 400,
      message: `Previous response with id '${parsed.previousResponseId}' was not found.`,
      type: "invalid_request_error",
      code: "previous_response_not_found",
      param: "previous_response_id",
    });
  }
  const conversation = [...(previous?.messages ?? []), ...parsed.request.messages];
  const ir: IRRequest = { ...parsed.request, messages: conversation, model: target.model };
  const adapter = getAdapter(target.provider.kind);
  const responseId = newId("resp_");
  const createdAt = nowSeconds(deps);
  const previousResponseId = parsed.previousResponseId;
  if (parsed.stream) {
    const upstream = adapter.buildRequest(target, ir, { stream: true });
    const handle = await sendUpstream(adapter, target, upstream, {
      signal: c.req.raw.signal,
      timeoutMs: target.provider.timeoutMs,
    });
    handle.cleanup();
    const body = await streamBody(handle.response, target);
    const accumulator = createResponseAccumulator();
    const state: ResponsesStreamState = {
      responseId,
      conversation,
      store: parsed.store,
      errorSeen: false,
    };
    const events = responsesEvents(adapter.parseStream(body, target), accumulator, deps, state);
    const stream = createResponsesStream(events, {
      id: responseId,
      createdAt,
      model: parsed.request.model,
      previousResponseId,
    });
    return sseResponse(stream);
  }
  const upstream = adapter.buildRequest(target, ir, { stream: false });
  const handle = await sendUpstream(adapter, target, upstream, {
    signal: c.req.raw.signal,
    timeoutMs: target.provider.timeoutMs,
  });
  const json = await readUpstreamJson(handle, target);
  const response = adapter.parseResponse(json, target);
  if (parsed.store) {
    deps.store.set(responseId, [...conversation, responseToAssistantMessage(response)]);
  }
  return jsonResponse(
    formatResponsesResponse(response, {
      id: responseId,
      createdAt,
      model: parsed.request.model,
      previousResponseId,
      store: parsed.store,
    }),
  );
}

async function handleEmbeddings(c: Context, deps: Deps): Promise<Response> {
  const parsed = parseEmbeddingsRequest(await readJsonBody(c.req.raw));
  const target = await resolveTarget(parsed.model, deps, "embeddings");
  const adapter = getAdapter(target.provider.kind);
  if (adapter.buildEmbeddingRequest === undefined || adapter.parseEmbeddingResponse === undefined) {
    throw badRequest(
      `Provider "${target.providerName}" (${target.provider.kind}) does not support embeddings.`,
      "unsupported_operation",
    );
  }
  const upstream = adapter.buildEmbeddingRequest(target, parsed.request);
  const handle = await sendUpstream(adapter, target, upstream, {
    signal: c.req.raw.signal,
    timeoutMs: target.provider.timeoutMs,
  });
  const json = await readUpstreamJson(handle, target);
  const response = adapter.parseEmbeddingResponse(json, parsed.request);
  return jsonResponse(formatEmbeddingsResponse(response, { model: parsed.model }));
}

async function handleModels(deps: Deps): Promise<Response> {
  const discovered = await deps.discovery.list();
  return jsonResponse(
    formatModelsResponse(listModelIds(deps.config, discovered), nowSeconds(deps)),
  );
}

async function handleUsage(c: Context, deps: Deps): Promise<Response> {
  const range = parseUsageRange(c.req.query("range"));
  const generatedAt = deps.now();
  const entries = await deps.usage.fetchAll(range);
  return jsonResponse(formatUsageResponse(entries, generatedAt));
}

function createDeps(
  options: AppOptions,
  env: Readonly<Record<string, string | undefined>>,
  now: () => number,
  logger: Logger,
): Deps {
  const store =
    options.store ??
    new ResponseStore({
      ttlSeconds: options.config.responses.ttlSeconds,
      maxEntries: options.config.responses.maxEntries,
      now,
    });
  const catalog = new ModelCatalog({
    config: options.config,
    env,
    now,
    logger,
  });
  const discovery = new ModelDiscovery({
    config: options.config,
    env,
    now,
    logger,
    catalog,
  });
  const usage = new UsageService({
    config: options.config,
    env,
    now,
    logger,
  });
  return {
    config: options.config,
    env,
    store,
    discovery,
    catalog,
    usage,
    now,
    logger,
  };
}

export function createApp(options: AppOptions): Hono {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const logger = options.logger ?? createLogger();
  const deps = createDeps(options, env, now, logger);
  const app = new Hono();
  app.get("/healthz", () => jsonResponse({ status: "ok", service: "modelmadoguchi" }));
  app.use("/v1/*", async (c, next) => {
    const authError = authorize(c.req.header("authorization"), deps.config.auth.apiKeys);
    if (authError !== undefined) return errorResponse(authError);
    await next();
  });
  app.post("/v1/chat/completions", (c) => handleChat(c, deps));
  app.post("/v1/responses", (c) => handleResponses(c, deps));
  app.post("/v1/embeddings", (c) => handleEmbeddings(c, deps));
  app.get("/v1/models", () => handleModels(deps));
  app.get("/v1/usage", (c) => handleUsage(c, deps));
  app.notFound((c) =>
    errorResponse(
      new GatewayError({
        status: 404,
        message: `Unknown endpoint: ${c.req.method} ${c.req.path}`,
        type: "invalid_request_error",
        code: "not_found",
      }),
    ),
  );
  app.onError((error) => {
    const gatewayError = toGatewayError(error);
    if (!(error instanceof GatewayError)) {
      deps.logger.error(
        `Unhandled error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
    }
    return errorResponse(gatewayError);
  });
  return app;
}
