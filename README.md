# ModelMadoguchi

A small LLM/model reverse proxy for multi-provider routing, using Bun + Hono.

## What it does

ModelMadoguchi exposes OpenAI-compatible HTTP APIs to clients and translates
each request/response/stream into the configured upstream provider's wire
format.

Downstream endpoints (clients call these):

| Endpoint                    | Notes                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | OpenAI Chat Completions, streaming and non-streaming                                  |
| `POST /v1/responses`        | OpenAI Responses API, streaming and non-streaming, local `previous_response_id` state |
| `POST /v1/embeddings`       | OpenAI-compatible embeddings (OpenAI-compatible and Google upstreams)                 |
| `GET /v1/models`            | Lists configured aliases/targets plus models discovered from upstream `/models`       |
| `GET /healthz`              | Unauthenticated health check                                                          |

Upstream formats (`kind` in provider config):

| Kind               | Wire API                                                                          |
| ------------------ | --------------------------------------------------------------------------------- |
| `openai-chat`      | OpenAI-compatible `POST /chat/completions` (OpenAI, vLLM, Ollama, LM Studio, ...) |
| `openai-responses` | OpenAI `POST /responses`                                                          |
| `anthropic`        | Anthropic `POST /messages`                                                        |
| `google`           | Gemini `POST /models/{model}:generateContent` / `:streamGenerateContent?alt=sse`  |

Supported features in the MVP: text, streaming SSE, tool calling, image input,
reasoning/thinking passthrough, usage reporting, and request/response
translation across all four upstream formats.

## Quick start

```sh
nix develop
bun install --frozen-lockfile
cp modelmadoguchi.example.toml modelmadoguchi.toml
# edit modelmadoguchi.toml (downstream API keys, providers, models)

export OPENAI_API_KEY=sk-...
# export ANTHROPIC_API_KEY=...
# export GEMINI_API_KEY=...

bun run start
```

Call it with any OpenAI-compatible client:

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer change-me-downstream-key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"fast","messages":[{"role":"user","content":"Hello"}]}'
```

Streaming:

```sh
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer change-me-downstream-key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"fast","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

Responses API with local conversation state:

```sh
curl http://127.0.0.1:8787/v1/responses \
  -H 'Authorization: Bearer change-me-downstream-key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude","input":"Hello"}'

# pass the returned "id" as "previous_response_id" on the next request
```

Embeddings:

```sh
curl http://127.0.0.1:8787/v1/embeddings \
  -H 'Authorization: Bearer change-me-downstream-key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"openai/text-embedding-3-small","input":["hello","world"]}'
```

## Configuration

Configuration is TOML. See [`modelmadoguchi.example.toml`](modelmadoguchi.example.toml)
for a complete example. `modelmadoguchi.toml` is gitignored.

The configuration JSON Schema is generated from the shared field definitions in
`src/config/spec.ts` and committed as
[`modelmadoguchi.schema.json`](modelmadoguchi.schema.json). Editors with TOML
language-server support pick it up from the `#:schema` directive in
[`modelmadoguchi.example.toml`](modelmadoguchi.example.toml). CI regenerates
the schema on main after changes to `src/config/spec.ts`; run `bun run schema`
locally to preview.

```toml
[server]
host = "127.0.0.1"
port = 8787

[auth]
api_keys = ["downstream-key"]

[responses]
ttl_seconds = 3600
max_entries = 1000

[providers.openai]
kind = "openai-chat"
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY"

[models."fast"]
target = "openai/gpt-4o-mini"
```

### Model addressing

The `model` field in a request can be:

- an alias defined in `[models."<alias>"] target = "provider/model"`, or
- a direct `provider/model` name, e.g. `openai/gpt-4o-mini`.

Aliases are checked first; a direct name splits on the first `/`, so upstream
model ids may themselves contain slashes (for example
`openrouter/anthropic/claude-sonnet-4-5`).

Models discovered from upstream `GET /models` are advertised by `GET /v1/models`
as `provider/model` ids and are usable with the direct form immediately; no
`[models]` entry is required.

### Upstream model discovery

`GET /v1/models` queries each configured provider's model list endpoint and
merges the results with configured aliases and targets:

- `openai-chat` / `openai-responses`: `GET {base_url}/models` (supports
  `has_more`/`last_id` pagination when the upstream provides it; legacy flat
  `data[]` responses also work).
- `anthropic`: `GET {base_url}/models?limit=1000` (follows `has_more` with
  `after_id=last_id`).
- `google`: `GET {base_url}/models?pageSize=1000` (follows `nextPageToken` and
  strips the `models/` prefix; entries with `supportedGenerationMethods` are
  kept only when they support generation or embeddings).

Discovered ids are exposed as `provider/model`. By default each `GET /v1/models`
request fetches fresh lists, so new upstream models appear without a restart or
config change. Failures (including a missing upstream API key) are logged as
warnings and skipped; configured models are still returned. A provider whose
model list endpoint is unsupported can be opted out with `discover_models = false`.

```toml
[discovery]
enabled = true        # set false to disable upstream model discovery entirely
ttl_seconds = 0       # 0 = fetch on every GET /v1/models; >0 caches per provider
timeout_ms = 10000    # timeout for each upstream model-list request

[providers.local]
kind = "openai-chat"
base_url = "http://127.0.0.1:11434/v1"
discover_models = true # default; set false if this provider has no GET /models
```

### Authentication

Downstream API keys are required. They come from `[auth] api_keys` or the
comma-separated `MODELMADOGUCHI_API_KEYS` environment variable (env wins).
Clients send `Authorization: Bearer <key>`.

Upstream credentials are never stored in the config file: a provider names an
environment variable with `api_key_env`. If the variable is missing, the
server still starts (with a warning) and requests routed to that provider fail
with a clear error.

### Provider options

Common: `kind`, `base_url`, `api_key_env`, `headers`, `timeout_ms`,
`discover_models` (default `true`; whether `GET /v1/models` may query this
provider's `/models` endpoint).

- `openai-chat`: `max_tokens_field` (`"max_completion_tokens"` default, or
  `"max_tokens"` for older OpenAI-compatible servers).
- `anthropic`: `anthropic_version` (default `"2023-06-01"`),
  `send_sampling_params` (default `true`), `default_max_tokens` (default
  `8192`; Anthropic requires `max_tokens`).
- `google`: base URL includes the API version
  (`https://generativelanguage.googleapis.com/v1beta`).

Unknown config keys are logged as warnings and ignored so configs remain
forward-compatible; invalid values for supported keys fail startup.

### CLI and environment

```text
--config <path>   default: $MODELMADOGUCHI_CONFIG or ./modelmadoguchi.toml
--host <host>     overrides server.host
--port <port>     overrides server.port
--help, --version
```

## Nix

```sh
nix develop          # dev shell with bun, biome, treefmt, tombi, typos, actionlint
nix fmt              # format Nix/TOML/TS/JS/JSON/MD/YAML/actions
nix flake check      # formatting, lint, typecheck, test, and package build
nix build            # compiled binary at result/bin/modelmadoguchi
nix run . -- --config ./modelmadoguchi.toml
```

The flake does not use bun2nix. A fixed-output derivation fetches the
`bun.lock` dependency tree for the build, test, lint and typecheck checks; the
dev shell uses the same nixpkgs Bun version as the build.

## Development

```sh
bun run lint          # biome lint .
bun run format        # biome format --write .
bun run typecheck     # bun check
bun test              # bun test
bun run schema        # regenerate modelmadoguchi.schema.json
bun run schema:check  # verify the committed schema is current
bun run verify        # lint + typecheck + test
```

CI generates the schema and validates the TOML files (including the example)
against it, but does not require the committed schema to be updated in pull
requests. On main, changes to config definitions trigger
`.github/workflows/update-schema.yml`, which regenerates and auto-merges the
schema update after `ci` passes.

Biome is configured with strict rules (function length, cognitive complexity,
parameter count, nesting, no `any`, no non-null assertions, no unsafe casts,
type-aware promise rules). Tests use `bun:test` and local mock upstream servers.
See [`AGENTS.md`](AGENTS.md) for operating rules.

## Known limitations (MVP)

- Fallback routing is not enabled yet. `resolveModel` returns an ordered target
  list so it can be added later; no fallback config key is accepted yet (an
  unknown key is warned and ignored).
- Responses API state is in-memory only and is lost on restart. `store: false`
  disables storing a response.
- Reasoning/thinking text is passed through, but opaque provider state is only
  round-tripped when the downstream echoes it; cross-provider reasoning replay
  is best-effort.
- Anthropic sampling parameters are version/model dependent; adjust
  `anthropic_version` and `send_sampling_params` if a model rejects them.
- Gemini remote HTTP(S) image URLs are forwarded as `fileData`; inline data
  URLs are the well-supported path.
- Gemini embeddings do not report token usage; usage fields fall back to 0.
- No web UI yet; the HTTP API and `/healthz` are the interface.
- Only TOML config is supported; a TypeScript config loader is planned.

## License

[MIT](LICENSE)
