# Known limitations

These are current limitations and compatibility caveats. They describe the
present state, not a roadmap.

## Routing

- Fallback routing is not implemented; only the first resolved target is used.
  No fallback config key is accepted yet; an unknown key is warned and ignored.
- `auto` providers require an OpenCode Go/Console-style model catalog with `api`
  protocol entries and `base_url`; `type` and `recommended_api` are used when
  present. A model whose catalog entry lacks a supported native protocol (for
  example only `interactions`/`systemone`) is not routable; decision models are
  omitted from `GET /v1/models`. If the catalog is temporarily unavailable and
  no cached copy exists, requests fail with `catalog_unavailable`. If an entry
  has no usable `api`/`base_url` metadata (for example a degraded catalog
  response), requests fail with `catalog_metadata_unavailable`.
- `auto` routing does not override ModelMadoguchi's IR limitations: requests are
  still translated through the IR and the selected adapter, so provider-specific
  features that the IR cannot represent remain unsupported.
- `auto` trusts the `api.*.base_url` values from the catalog and sends the
  provider API key to those URLs (as `Authorization: Bearer` and, for Anthropic
  and Google, also the native auth header). Only point `auto` at a trusted
  catalog endpoint.

## Responses API state

- Conversation state for `previous_response_id` is in memory only and is lost on
  restart. `store: false` disables storing a response.

## Reasoning and thinking

- Reasoning/thinking text is passed through, but provider-specific reasoning
  state is preserved only when the client echoes it back. Cross-provider
  reasoning replay is best-effort.

## Provider-specific caveats

- Anthropic sampling parameters are version/model dependent; adjust
  `anthropic_version` and `send_sampling_params` if a model rejects them.
- `auto` uses the catalog's `recommended_api` when supported and otherwise falls
  back to another supported native protocol. `interactions` is not implemented;
  Gemini models fall back to `generate-content`. `systemone` (decision) models
  are not supported.
- Gemini remote HTTP(S) image URLs are forwarded as `fileData`; inline data URLs
  are the well-supported path.
- Gemini embeddings do not report token usage; usage fields fall back to 0.

## Usage

- `GET /v1/usage` supports only five usage sources: `opencode-go`,
  `opencode-console`, `openrouter`, `deepseek`, and `moonshot`. The default
  `usage_api = "auto"` recognizes only the hosts and paths documented in
  [Configuration](configuration.md#upstream-usage); other providers are omitted
  unless `usage_api` explicitly forces a source (for example for a relay).
- OpenAI and Anthropic admin usage APIs are not implemented, so OpenAI and
  Anthropic providers have no auto-detected usage source.
- Usage is account- or workspace-level data (quota windows, exported aggregate
  usage, spend, credits, balances), not per-request token usage. Per-request
  usage is already reported in Chat Completions and Responses responses.
- Provider entries are reported independently: balances, spend, credits, and
  quota percentages are not combined or summed into a single total, and
  currencies are not converted.
- OpenCode Console exports require a key with `Usage › Read`. The export covers
  at most 90 days (`range` accepts only `7d`, `30d`, and `90d`). The export's day
  and user columns are not exposed; Console usage is returned as `totals` and
  `by_model` rows grouped by provider and model.
- OpenRouter credits can be unavailable (for example for organization keys).
  The provider entry still returns `status: "ok"` with the available part (for
  example `spend` only) when the credits request fails.
- A provider failure is reported as a `status: "error"` entry with
  `error: { status, type, code, message }`; `GET /v1/usage` itself still returns
  HTTP `200`. A missing upstream API key is reported as
  `upstream_api_key_missing` without an upstream request.
- Successful per-provider results are cached in memory for `[usage] ttl_seconds`
  (default `0`, no cache) and keep their original `fetched_at` until they
  expire, so results can be stale for up to the TTL; errors are never cached.
  The cache is not persistent and is lost on restart.

## API compatibility

- Only a subset of OpenAI request fields is supported. Recognized but
  unsupported options are rejected with a `400` error; unknown fields may be
  ignored.
- `/v1/responses` rejects `conversation`, `background` mode, `input_file`, and
  `input_image` with a `file_id`.
- `/v1/embeddings` accepts a string or an array of strings and only
  `encoding_format: "float"`. Token arrays are not supported.
- `/v1/chat/completions` rejects audio and file content parts.
- `/v1/embeddings` is available for `openai-chat`, `google`, and `auto` provider
  kinds (for `auto`, only models with a supported `embeddings` protocol).

## Interface

- No web UI; the HTTP API and `/healthz` are the interface.
- Only TOML configuration is supported.
- The container image is distroless and has no shell, package manager, or
  built-in `HEALTHCHECK`; probe `/healthz` externally. See
  [Container image](container.md).
