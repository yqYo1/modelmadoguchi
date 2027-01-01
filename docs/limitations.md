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

## Request headers

- Only downstream request headers are forwarded; upstream response headers are
  not copied to the downstream response.
- Forwarding and `[[header_rules]]` apply to chat, Responses, and embeddings
  upstream requests. Model discovery and `auto` catalog fetches use their own
  headers.
- Reserved auth, cookie, hop-by-hop, body/encoding, and accept headers are never
  forwarded automatically. Rules can set them explicitly, but adapter-managed
  auth and content negotiation headers still win.
- Rule conditions inspect the original downstream request headers, not headers
  changed by earlier rules. Patterns are exact matches or `*` wildcards, not
  regular expressions. A missing `{header:NAME}` placeholder becomes an empty
  string.
- There is no per-provider forwarding switch. Disable forwarding globally with
  `[request_headers] forward = false` and use provider-scoped rules to copy only
  the headers you need, or exclude specific names globally. Forwarded
  downstream headers can affect upstream behavior, so expose the proxy only to
  trusted clients.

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
