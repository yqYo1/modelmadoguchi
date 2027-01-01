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

### `[request_headers]`

| Key       | Default | Notes                                                                     |
| --------- | ------- | ------------------------------------------------------------------------- |
| `forward` | `true`  | Forward safe downstream request headers to upstream requests.             |
| `exclude` | `[]`    | Additional header names never forwarded automatically (case-insensitive). |

### `[[header_rules]]`

Ordered conditional header rules; see
[Request headers and header rules](#request-headers-and-header-rules).

| Key               | Default | Notes                                                                                                  |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `models`          | none    | Glob patterns matched against the trimmed requested `model` value (alias or `provider/model`).         |
| `upstream_models` | none    | Glob patterns matched against the resolved upstream model id (before provider-specific normalization). |
| `providers`       | none    | Glob patterns matched against the configured provider name.                                            |
| `provider_kinds`  | none    | Glob patterns matched against the configured provider kind (`auto` for auto providers).                |
| `upstream_kinds`  | none    | Glob patterns matched against the effective wire kind after `auto` resolution.                         |
| `request_headers` | none    | Table of downstream header name → glob pattern; every entry must match.                                |
| `header_exists`   | none    | Downstream header names that must be present.                                                          |
| `header_absent`   | none    | Downstream header names that must be absent.                                                           |
| `set`             | none    | Headers to set; values support `{header:NAME}` interpolation.                                          |
| `remove`          | none    | Header names to remove.                                                                                |

### `[providers.<name>]`

| Key                    | Default                      | Notes                                                                                                                                                                                                                         |
| ---------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                 | required                     | One of `openai-chat`, `openai-responses`, `anthropic`, `google`, or `auto`. See [Catalog-driven native routing](#catalog-driven-native-routing-kind-auto).                                                                    |
| `base_url`             | provider-specific public API | Base URL; trailing slashes are stripped. The Google base URL includes the API version (`https://generativelanguage.googleapis.com/v1beta`). For `auto`, the catalog root; see below.                                          |
| `api_key_env`          | none                         | Name of the environment variable holding the upstream API key. Omit it for local servers that need no auth.                                                                                                                   |
| `headers`              | `{}`                         | Table of string headers sent upstream. Values are literal (no environment expansion); matching header rules can override them; adapter auth (when configured) and `content-type`/`accept` defaults override conflicting keys. |
| `timeout_ms`           | `120000`                     | Positive number. Upstream request timeout. Discovery uses `[discovery] timeout_ms` instead.                                                                                                                                   |
| `discover_models`      | `true`                       | Whether `GET /v1/models` may query this provider's model list. For `auto`, controls listing only; the catalog is still fetched for routing.                                                                                   |
| `max_tokens_field`     | `"max_completion_tokens"`    | `openai-chat` only (also applies to `auto` when it selects `openai-chat`). Use `"max_tokens"` for older OpenAI-compatible servers.                                                                                            |
| `anthropic_version`    | `"2023-06-01"`               | `anthropic` only (also applies to `auto` when it selects `anthropic`).                                                                                                                                                        |
| `send_sampling_params` | `true`                       | `anthropic` only (also applies to `auto` when it selects `anthropic`). Set `false` to omit `temperature`, `top_p`, and `top_k`.                                                                                               |
| `default_max_tokens`   | `8192`                       | `anthropic` only (also applies to `auto` when it selects `anthropic`). Anthropic requires `max_tokens`.                                                                                                                       |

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
Downstream request headers are forwarded by default, so a client-supplied
`x-opencode-session` reaches the upstream; `[[header_rules]]` can map another
header (for example `x-client-session`) to it or add one conditionally. A static
`x-opencode-session` in provider `headers` is shared by every conversation.
Provider `headers` override forwarded headers, so remove a static
`x-opencode-session` to forward the client value.
See [Request headers and header rules](#request-headers-and-header-rules).

```toml
[providers.opencode-go]
kind = "auto"
base_url = "https://opencode.ai/inference/go"
api_key_env = "OPENCODE_API_KEY"
headers = { "User-Agent" = "modelmadoguchi/0.1" }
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

## Request headers and header rules

By default (`[request_headers] forward = true`), downstream request headers
are forwarded to the upstream request for chat, Responses, and embeddings
requests. Model discovery and catalog fetches do not use these settings.

Reserved headers are never forwarded automatically:
`authorization`, `proxy-authorization`, `x-api-key`, `x-goog-api-key`,
`cookie`, `set-cookie`, `host`, `content-length`, `content-type`,
`content-encoding`, `accept`, `accept-encoding`, `connection`, `keep-alive`,
`proxy-authenticate`, `te`, `trailer`, `transfer-encoding`, `upgrade`, and
`expect`. Add more names with `[request_headers] exclude` (case-insensitive).
Downstream auth and cookies are therefore not leaked upstream by forwarding.
`exclude` only suppresses automatic forwarding. Rules can still inspect and
interpolate excluded headers, and conditions/`{header:...}` can read any
downstream header, including reserved ones.

Precedence (later wins):

1. Forwarded downstream headers.
2. Provider `headers`.
3. Matching `[[header_rules]]` in config order.
4. Adapter-managed headers: auth (`Authorization`, `x-api-key`,
   `x-goog-api-key`), `content-type`, `accept`, and `anthropic-version`. For
   `auto`, `Authorization: Bearer` is also applied after rules.

Header names are case-insensitive and are compared and overridden
case-insensitively; values are case-sensitive. Rules can explicitly set
reserved headers, but adapter-managed headers still override them (a rule
cannot replace the provider's API key, for example). Transport-managed headers
such as `host` and `content-length` remain controlled by the HTTP client even
if a rule sets them.

`[[header_rules]]` are evaluated in order and every matching rule applies.
Within a rule, `remove` runs before `set`. A rule matches when all of its
specified conditions match:

- `models`: trimmed requested `model` value (an alias or `provider/model`).
- `upstream_models`: resolved upstream model id (before provider-specific
  normalization).
- `providers`: configured provider name.
- `provider_kinds`: configured provider kind (`auto` for auto providers).
- `upstream_kinds`: effective wire kind after `auto` resolution.
- `request_headers`: table of `{ "name" = "pattern" }`; each named downstream
  header must exist and match its pattern.
- `header_exists` / `header_absent`: downstream header names that must be
  present/absent (case-insensitive).

Conditions inspect the original downstream request headers, not headers
modified by earlier rules. An array condition matches when any entry matches;
an omitted or empty array imposes no constraint. Patterns are exact strings or
`*` wildcards (not regular expressions). `set` values support `{header:NAME}`
interpolation, replaced with the original downstream header value or an empty
string when the header is absent.

This example maps a downstream client session header to OpenCode's session
header only for the `opencode-go` provider, and sets a tag for one model:

```toml
[request_headers]
forward = true
exclude = ["x-internal"]

[[header_rules]]
providers = ["opencode-go"]
request_headers = { "x-client-session" = "ses_*" }
set = { "x-opencode-session" = "{header:x-client-session}" }
remove = ["x-debug"]

[[header_rules]]
models = ["fast"]
header_exists = ["x-trace"]
set = { "x-route-tag" = "fast" }
```

Set `[request_headers] forward = false` to disable automatic forwarding while
still using rules to copy or synthesize selected headers. Downstream-supplied
headers can affect upstream behavior; only expose the proxy to trusted
clients.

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
