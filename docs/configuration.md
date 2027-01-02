# Configuration

ModelMadoguchi reads a TOML configuration file at startup. The repository
includes [`modelmadoguchi.example.toml`](../modelmadoguchi.example.toml) as a
full example; copy it to `modelmadoguchi.toml` (gitignored) and edit it.

The configuration JSON Schema is generated from the shared field definitions in
`src/config/spec.ts` and committed as
[`modelmadoguchi.schema.json`](../modelmadoguchi.schema.json). Editors with TOML
language-server support pick it up from the `#:schema` directive in
[`modelmadoguchi.example.toml`](../modelmadoguchi.example.toml). Run
`bun run schema` to regenerate the schema locally; `bun run schema:check`
verifies the committed schema. CI checks that a fresh schema can be generated
and validates TOML against it, but pull requests do not need to update the
committed schema; `main` updates it automatically.

```toml
[server]
host = "127.0.0.1"
port = 8787

[auth]
api_keys = ["change-me-downstream-key"]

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

Unknown or not-yet-supported keys are logged as warnings and ignored, and the
server still starts. Invalid values for supported keys fail startup. The config
file is read at startup; restart the server to apply changes.

## Configuration reference

### `[server]`

| Key    | Default     | Notes                                  |
| ------ | ----------- | -------------------------------------- |
| `host` | `127.0.0.1` | Bind address.                          |
| `port` | `8787`      | Bind port, an integer from 1 to 65535. |

### `[auth]`

| Key        | Default                                   | Notes                                                                                                                                              |
| ---------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api_keys` | required unless `MODELMADOGUCHI_API_KEYS` | Array of downstream Bearer keys. At least one key is required; startup fails otherwise. A non-empty `MODELMADOGUCHI_API_KEYS` overrides this list. |

### `[responses]`

| Key           | Default | Notes                                                                                |
| ------------- | ------- | ------------------------------------------------------------------------------------ |
| `ttl_seconds` | `3600`  | Positive integer. Stored responses expire after this much inactivity.                |
| `max_entries` | `1000`  | Positive integer. Maximum stored responses; least-recently-used entries are evicted. |

### `[discovery]`

| Key           | Default | Notes                                                                                      |
| ------------- | ------- | ------------------------------------------------------------------------------------------ |
| `enabled`     | `true`  | Set `false` to disable upstream model discovery entirely.                                  |
| `ttl_seconds` | `0`     | `0` queries each provider on every `GET /v1/models`; a positive value caches per provider. |
| `timeout_ms`  | `10000` | Positive number. Timeout for each upstream model-list request.                             |

### `[usage]`

| Key           | Default | Notes                                                                                                                |
| ------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `ttl_seconds` | `0`     | `0` fetches on every `GET /v1/usage`; a positive value caches successful per-provider results for that many seconds. |
| `timeout_ms`  | `10000` | Positive number. Timeout for each upstream usage request.                                                            |

### `[providers.<name>]`

| Key                    | Default                      | Notes                                                                                                                                                                                                                                     |
| ---------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                 | required                     | One of `openai-chat`, `openai-responses`, `anthropic`, `google`, or `auto`. See [Catalog-driven native routing](#catalog-driven-native-routing-kind-auto).                                                                                |
| `base_url`             | provider-specific public API | Base URL; trailing slashes are stripped. The Google base URL includes the API version (`https://generativelanguage.googleapis.com/v1beta`). For `auto`, the catalog root; see below.                                                      |
| `api_key_env`          | none                         | Name of the environment variable holding the upstream API key. Omit it for local servers that need no auth.                                                                                                                               |
| `headers`              | `{}`                         | Table of string headers sent upstream. Values are literal (no environment expansion); adapter auth (when configured) and `content-type`/`accept` defaults override conflicting keys.                                                      |
| `timeout_ms`           | `120000`                     | Positive number. Upstream request timeout. Discovery uses `[discovery] timeout_ms` and usage uses `[usage] timeout_ms` instead.                                                                                                           |
| `discover_models`      | `true`                       | Whether `GET /v1/models` may query this provider's model list. For `auto`, controls listing only; the catalog is still fetched for routing.                                                                                               |
| `usage_api`            | `"auto"`                     | Upstream usage API for `GET /v1/usage`: `auto` (default) detects from `kind` and `base_url`, `none` opts out, or force `opencode-go`, `opencode-console`, `openrouter`, `deepseek`, or `moonshot`. See [Upstream usage](#upstream-usage). |
| `max_tokens_field`     | `"max_completion_tokens"`    | `openai-chat` only (also applies to `auto` when it selects `openai-chat`). Use `"max_tokens"` for older OpenAI-compatible servers.                                                                                                        |
| `anthropic_version`    | `"2023-06-01"`               | `anthropic` only (also applies to `auto` when it selects `anthropic`).                                                                                                                                                                    |
| `send_sampling_params` | `true`                       | `anthropic` only (also applies to `auto` when it selects `anthropic`). Set `false` to omit `temperature`, `top_p`, and `top_k`.                                                                                                           |
| `default_max_tokens`   | `8192`                       | `anthropic` only (also applies to `auto` when it selects `anthropic`). Anthropic requires `max_tokens`.                                                                                                                                   |

The default `base_url` for each kind is the provider's public API endpoint:
`https://api.openai.com/v1` for `openai-chat` and `openai-responses`,
`https://api.anthropic.com/v1` for `anthropic`, and
`https://generativelanguage.googleapis.com/v1beta` for `google`. For `auto`, the
default is the OpenCode Go catalog root, `https://opencode.ai/inference/go`.

If `api_key_env` is set but the variable is missing, the server still starts with
a warning, and requests routed to that provider fail with a clear error.

### `[models.<alias>]`

| Key      | Default  | Notes                                                                            |
| -------- | -------- | -------------------------------------------------------------------------------- |
| `target` | required | `provider/model`. The provider must be configured; invalid targets fail startup. |

## Model addressing

The `model` field in a request can be:

- an alias defined in `[models."<alias>"] target = "provider/model"`, or
- a direct `provider/model` name, e.g. `openai/gpt-4o-mini`.

Aliases are checked first; a direct name splits on the first `/`, so upstream
model ids may themselves contain slashes (for example
`openrouter/anthropic/claude-sonnet-4-5`).

Models discovered from upstream `GET /models` are advertised by `GET /v1/models`
as `provider/model` ids and are usable with the direct form immediately; no
`[models]` entry is required.

## Catalog-driven native routing (`kind = "auto"`)

`kind = "auto"` routes each model through its native upstream API instead of
relying on an upstream gateway to translate formats. It fetches an
OpenAI-shaped model catalog from `{base_url}/v1/models` (or `{base_url}/models`
when `base_url` already ends in `/v1`) and reads each entry's `type`, `api`
protocol map, and `recommended_api` (the OpenCode Go/Console model-list shape).
The catalog's protocol `base_url` values become the upstream base URLs.

Protocol selection for chat and Responses requests:

1. Use `recommended_api` when it is a supported protocol.
2. Otherwise use the first supported native protocol in this order:
   `chat-completions`, `responses`, `messages`, `generate-content`.
3. Use the matching adapter: `chat-completions` → `openai-chat`,
   `responses` → `openai-responses`, `messages` → `anthropic`,
   `generate-content` → `google`.
4. Embedding requests use the `embeddings` protocol with `openai-chat`.

`interactions` and `systemone` have no ModelMadoguchi adapter. A model that only
advertises unsupported protocols is omitted from `GET /v1/models` and requests
for it fail with `unsupported_model_operation`; `gemini-4-argon`, for example,
falls back from `interactions` to `generate-content`. Models with
`type = "decision"` are omitted. `type` must be `chat` for chat/Responses
requests and `embedding` for embeddings; a missing `type` is allowed when the
required protocol exists.

For `auto`, requests include `Authorization: Bearer <api_key>` in addition to
the selected adapter's native auth header (`x-api-key` for Anthropic,
`x-goog-api-key` for Google). Provider `headers` (for example
`x-opencode-session` and `User-Agent`) are still applied.

OpenCode Go requires a stable `x-opencode-session` on inference requests.
Because provider `headers` are static, a value set there is shared by every
conversation; ModelMadoguchi does not currently forward a downstream
`x-opencode-session`. Use a static value only for single-conversation
deployments, or add per-conversation forwarding/synthesis.

```toml
[providers.opencode-go]
kind = "auto"
base_url = "https://opencode.ai/inference/go"
api_key_env = "OPENCODE_API_KEY"
headers = { "User-Agent" = "modelmadoguchi/0.1", "x-opencode-session" = "ses_..." }
```

The catalog is cached in memory. `[discovery] ttl_seconds` controls how
`GET /v1/models` caches the list (`0` refreshes on every call). Routing uses at
least a 60-second cache and refreshes after that window or on a lookup miss, so
newly added upstream models are routable on first request without a restart or
config edit. Removed models disappear from the next catalog refresh; a removed
model can still be routed from cache until then (at most
`max(ttl_seconds, 60)` seconds after the last successful fetch under normal
operation). If a
catalog refresh fails, the last catalog is reused; without a cached catalog the
request fails with HTTP `503` and code `catalog_unavailable`. An entry without
usable `api`/`base_url` metadata (for example a degraded catalog response) fails
with `catalog_metadata_unavailable`; a catalog with no usable metadata at all is
treated as a failed refresh (`catalog_unavailable`). Catalog fetches use `[discovery] timeout_ms`
and are sent to the public list without credentials when the API key is
rejected with `401`/`403` (for example a service-account key without
`Models › Read`). `discover_models = false` suppresses `GET /v1/models` listing
for the provider but does not disable the catalog needed for routing. The same
applies to `[discovery] enabled = false`: it disables model-list discovery,
while `auto` routing still fetches the catalog on demand.

Miss-triggered refreshes are throttled to one per provider every 5 seconds, and
failed catalog fetches are retried after a 5-second guard, so repeated unknown
model requests do not amplify catalog traffic.

A model whose catalog entry lists only protocols without a ModelMadoguchi
adapter (for example only `interactions`) is omitted from `GET /v1/models` and
rejected with `unsupported_model_operation`. Supporting a brand-new native
protocol requires an adapter/code change; models using any of the four
supported protocols are followed automatically.

## Upstream model discovery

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
- `auto`: `GET {base_url}/v1/models` (or `{base_url}/models` when `base_url`
  ends in `/v1`). Lists models with a supported chat or embedding native
  protocol; see [Catalog-driven native routing](#catalog-driven-native-routing-kind-auto).

Discovered ids are exposed as `provider/model`. By default each `GET /v1/models`
request fetches fresh lists, so new upstream models appear without a restart or
config change.

A missing upstream API key is reported as a warning at startup, and discovery
skips that provider. Other discovery failures are logged as warnings and
skipped; configured models are still returned, and cached results are reused
when `ttl_seconds` is positive. A provider whose model list endpoint is
unsupported can be opted out with `discover_models = false`.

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

## Upstream usage

`GET /v1/usage` returns normalized usage from every configured provider that has
a usage source; the endpoint, response shape, and source-specific `usage` fields
are documented in [API](api.md#usage). A provider's source is selected by its
`usage_api` option:

- `auto` (default) detects the source from the provider's `base_url` and, for
  `kind = "auto"`, its path:
  - `opencode.ai` or `*.opencode.ai`: path `/inference/go` or `/zen/go` (or a
    subpath such as `/inference/go/openai/v1`,
    `/inference/go/anthropic/v1`, `/inference/go/google/v1beta`, or
    `/zen/go/...`) selects `opencode-go`; path `/console/api` (or below)
    selects `opencode-console`; other paths (for example `/inference/v1`) have
    no usage source.
  - `openrouter.ai` or `*.openrouter.ai` selects `openrouter`.
  - `deepseek.com` or `*.deepseek.com` (for example `api.deepseek.com`)
    selects `deepseek`.
  - `moonshot.ai`, `*.moonshot.ai`, `moonshot.cn`, or `*.moonshot.cn` (for
    example `api.moonshot.ai`) selects `moonshot`.
  - for `kind = "auto"` with any other host, path `/console/api` (or below)
    selects `opencode-console`, and path `/go` or `/go/...` (for example
    `/go/v1`) selects `opencode-go`. This fallback covers custom relays and
    test servers.
  - otherwise there is no usage source.
- `none` opts the provider out; it is omitted from `GET /v1/usage`.
- An explicit source (`opencode-go`, `opencode-console`, `openrouter`,
  `deepseek`, or `moonshot`) forces that source regardless of `base_url`, for
  example for a relay that proxies a supported provider.

On OpenCode hosts (`opencode.ai`), an explicit OpenCode source maps the
documented OpenCode base path families to the corresponding usage API root:
`usage_api = "opencode-console"` on an OpenCode Go or pay-as-you-go base (for
example `/inference/go`, `/inference/go/...`, or `/inference/v1`) queries
`/console/api/v2/usage/export`, and `usage_api = "opencode-go"` on a
`/console/api` or `/console` base queries `/inference/go/v1/usage`. Other base
paths are used as-is with the source path appended. One OpenCode provider can
therefore query the other usage API with the same key.

Usage requests use the provider's `api_key_env` and `headers`, with Bearer
authentication when `api_key_env` resolves; an `Authorization` header in
`headers` is replaced in that case. Each request times out after
`[usage] timeout_ms`.

`[usage] ttl_seconds` caches successful per-provider results in memory, keyed by
provider name and `range`; errors are never cached. Cached entries keep their
original `fetched_at`, while `generated_at` is the current request time. With
`ttl_seconds = 0` (the default), every request fetches fresh data. The `range`
query (`7d`, `30d`, or `90d`; default `30d`) selects the OpenCode Console export
window and is part of its cache key; other sources ignore it. An invalid `range`
returns HTTP `400` with code `invalid_range`.

```toml
[usage]
ttl_seconds = 30      # 0 = fetch every request; >0 caches per provider and range
timeout_ms = 10000    # timeout for each upstream usage request

# OpenCode Go auto provider: "auto" detects the opencode-go usage source from base_url.
[providers.opencode-go]
kind = "auto"
base_url = "https://opencode.ai/inference/go"
api_key_env = "OPENCODE_API_KEY"
usage_api = "auto" # default; detects opencode-go from the /inference/go path

# OpenCode Console: "auto" detects the opencode-console usage source from base_url.
[providers.opencode-console]
kind = "auto"
base_url = "https://opencode.ai/console/api"
api_key_env = "OPENCODE_CONSOLE_API_KEY"
usage_api = "auto" # default; detects opencode-console from the /console/api path
```

OpenAI and Anthropic admin usage APIs are not implemented. See
[Known limitations](limitations.md#usage) for provider-specific caveats, such as
OpenCode Console key permissions and OpenRouter organization keys.

## Authentication

Downstream API keys are required. They come from `[auth] api_keys` or the
comma-separated `MODELMADOGUCHI_API_KEYS` environment variable; a non-empty
environment value overrides the config list. Clients send
`Authorization: Bearer <key>`.

Upstream API keys are referenced through `api_key_env`; omit it for local
servers that need no auth. If the variable is missing, the server still starts
with a warning and requests routed to that provider fail with a clear error.

Custom `headers` values are literal strings and can contain sensitive data.
Keep `modelmadoguchi.toml` gitignored and never commit real secrets.

## CLI and environment

| Option            | Default                                             | Notes                    |
| ----------------- | --------------------------------------------------- | ------------------------ |
| `--config <path>` | `$MODELMADOGUCHI_CONFIG` or `./modelmadoguchi.toml` | Config file path.        |
| `--host <host>`   | `server.host` or `127.0.0.1`                        | Overrides `server.host`. |
| `--port <port>`   | `server.port` or `8787`                             | Overrides `server.port`. |
| `--help`, `-h`    |                                                     | Show help.               |
| `--version`, `-v` |                                                     | Show version.            |

| Environment variable      | Notes                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `MODELMADOGUCHI_CONFIG`   | Config file path used when `--config` is omitted.                                   |
| `MODELMADOGUCHI_API_KEYS` | Comma-separated downstream API keys. A non-empty value overrides `[auth] api_keys`. |
| `<api_key_env>`           | Per-provider upstream API key variable named by `providers.<name>.api_key_env`.     |
