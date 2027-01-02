# Architecture

ModelMadoguchi is a reverse proxy built around a provider-agnostic intermediate
representation (IR). Downstream endpoints parse client requests into IR; an
upstream adapter translates IR into the provider's wire format. Responses and
streams travel back through the same IR.

## Request flow

1. A downstream parser in `src/downstream/` parses the client request into an `IRRequest`.
2. `src/routing/` resolves the requested model to a provider and upstream model. For an `auto` provider, it also reads the provider's model catalog and resolves the model's native protocol, adapter kind, and base URL.
3. The provider's adapter in `src/adapters/<kind>/` builds the upstream request.
4. `src/server/` sends the request and converts transport and HTTP failures into gateway errors.
5. The adapter parses the upstream response or stream into IR.
6. The downstream formatter renders the IR in the client-facing API shape.

Streaming responses follow the same path: the adapter yields IR stream events,
and the downstream stream formatter emits the client's SSE format.

`GET /v1/usage` does not use the IR or adapter pipeline. `src/usage/sources.ts`
selects each provider's usage source. `src/usage/service.ts` fetches the sources
in parallel, aggregates normalized results, isolates per-provider errors, and
caches successful results. `src/downstream/usage.ts` parses the optional
`range` query and formats the response. See [API](api.md#usage) and
[Configuration](configuration.md#upstream-usage).

## Code layout

- `src/ir/`: provider-agnostic request, response, content, tool, usage, and stream types and helpers.
- `src/adapters/<kind>/`: upstream wire translation for `openai-chat`, `openai-responses`, `anthropic`, and `google`. Adapters see only IR types.
- `src/downstream/`: downstream API parsing and formatting (`chat`, `responses`, `embeddings`, `models`, `usage`).
- `src/config/`: TOML config parsing and validation plus shared schema definitions (`spec.ts`, `generate-schema.ts`, `json-schema.ts`).
- `src/routing/`: model alias and `provider/model` resolution, upstream model list discovery (`discovery.ts`), and catalog-driven native protocol selection (`catalog.ts`, `native.ts`).
- `src/usage/`: upstream usage API sources (`opencode-go`, `opencode-console`, `openrouter`, DeepSeek/Moonshot balances), per-provider source detection, aggregation, and caching (`sources.ts`, `service.ts`).
- `src/responses/store.ts`: in-memory Responses conversation state with TTL and LRU eviction.
- `src/server/`: SSE formatting, upstream HTTP, response helpers, and logging.
- `src/app.ts`: Hono app and request handlers.
- `src/index.ts`: CLI entry point.
- `src/errors.ts`: gateway error type and OpenAI-compatible error envelope.
- `src/util/`: id and JSON helpers.

## Extension rules

- Put new provider formats behind `UpstreamAdapter` in `src/adapters/<kind>/`. Adapters see only IR types.
- Keep `src/app.ts` and `src/downstream/` provider-agnostic. Do not add provider conditionals there.
- Downstream endpoints and upstream provider kinds are independent. Any configured provider kind can serve chat and Responses requests; embeddings are implemented only for `openai-chat`, `google`, and `auto` when it selects an embedding-capable native protocol (`embeddings` maps to `openai-chat`).
- `auto` is a routing mode, not a wire format: `src/routing/native.ts` resolves it to one of the four adapter kinds and a native base URL before `getAdapter` is called. The protocol mapping and catalog parsing live in `src/routing/catalog.ts`; adapters stay provider-agnostic.
- `GET /v1/usage` resolves each provider's usage source and aggregates normalized results; keep `src/downstream/usage.ts` provider-agnostic. Add new upstream usage APIs as source modules in `src/usage/` and register them in `src/usage/sources.ts`.
- Model resolution returns an ordered list of targets, but only the first target is used today. Fallback routing is not implemented; see [Known limitations](limitations.md).
- Configuration behavior is documented in [Configuration](configuration.md). Preserve its compatibility contract when adding config keys.
- Config field metadata lives in `src/config/spec.ts`; the parser and the JSON Schema generator both consume it. See [Development](development.md) for the schema workflow.

## Request state

`src/responses/store.ts` stores Responses conversation state in memory, keyed by
response id. Entries expire after an inactivity TTL and least-recently-used
entries are evicted when the store reaches its maximum size. See
[Configuration](configuration.md) for the settings.

## Build and runtime

`default.nix` builds the standalone executable with
`bun build src/index.ts --compile --production`. The executable embeds bundled
JavaScript and a copy of Bun, and runs on JavaScriptCore's JIT like `bun run`; it
is not an ahead-of-time (AOT) executable.

AOT (`bun compile` / `bun build --compile --aot`) is intentionally not used.
ModelMadoguchi is a long-running server: after warm-up, the JIT reaches parity
with or slightly better throughput than `bun run`, while AOT is experimental and
can be slower for untyped npm hot paths such as Hono. Bun's Hono benchmark
reports AOT about 11% slower after warm-up, with the JIT catching up in about
2.5 seconds.

`--production` sets `NODE_ENV=production` and enables minification. Bun 1.4.x
does not actually imply production/minification from `--compile` despite its
help text, so pass it explicitly. Bun 1.4.x's `Bun.serve` also checks the runtime
`NODE_ENV` for development mode, so deployments should set `NODE_ENV=production`
too. The build uses the default JIT policy (scale 1).

### Warm-up

The JIT starts in the interpreter and tiers up through Baseline JIT, DFG, and
FTL. The FTL threshold defaults to 64,000 executions (entry calls add 15 and
loop iterations add 1; Linux ARM64 with four or fewer cores scales the FTL
threshold by 4x). In local streaming benchmarks, the main request path reached
FTL within about 5 seconds, and throughput after a 15-second warm-up matched
`bun run`. For benchmarks, discard the first 10-15 seconds at the target load
(30 seconds if conservative), or wait until throughput and CPU per request
plateau. Production needs no manual warm-up, and `/healthz` becoming ready does
not mean the JIT is fully warm.
