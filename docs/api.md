# API

ModelMadoguchi exposes OpenAI-compatible HTTP APIs to clients and translates
each request, response, and stream into the configured upstream provider's wire
format. See [Getting started](getting-started.md) for request examples.

## Downstream endpoints

All `/v1/*` endpoints require `Authorization: Bearer <key>`. `GET /healthz` is
unauthenticated. See [Configuration](configuration.md) for authentication and
key setup.

| Endpoint                    | Notes                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | OpenAI Chat Completions, streaming and non-streaming.                                       |
| `POST /v1/responses`        | OpenAI Responses API, streaming and non-streaming, with local `previous_response_id` state. |
| `POST /v1/embeddings`       | OpenAI-compatible embeddings for `openai-chat`, `google`, and `auto` providers.             |
| `GET /v1/models`            | Lists configured aliases and targets plus models discovered from upstream model lists.      |
| `GET /v1/usage`             | Aggregated upstream usage for providers with a configured or detected usage source.         |
| `GET /healthz`              | Unauthenticated health check.                                                               |

## Upstream formats

`kind` in provider config selects the upstream wire API:

| Kind               | Wire API                                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openai-chat`      | OpenAI-compatible `POST /chat/completions` (OpenAI, vLLM, Ollama, LM Studio, ...)                                                                                                           |
| `openai-responses` | OpenAI `POST /responses`                                                                                                                                                                    |
| `anthropic`        | Anthropic `POST /messages`                                                                                                                                                                  |
| `google`           | Gemini `POST /models/{model}:generateContent` / `:streamGenerateContent?alt=sse`                                                                                                            |
| `auto`             | Catalog-driven native routing: reads `{base_url}/v1/models` and selects one of the four wire APIs per model. See [Configuration](configuration.md#catalog-driven-native-routing-kind-auto). |

## Supported features

The proxy supports text, streaming SSE, tool calling, image input,
reasoning/thinking passthrough, per-request token usage reporting, and
request/response translation across all four upstream formats.

## Request compatibility

Only a subset of OpenAI request fields is supported. Options that are recognized
but unsupported are rejected with a `400` error; do not assume other OpenAI
options are implemented. See [Known limitations](limitations.md) for examples
and provider-specific caveats.

## Usage

`GET /v1/usage` returns normalized usage from every configured provider that has
a usage source. Authentication is the downstream Bearer key used by the other
`/v1/*` endpoints. Usage is account- or workspace-level data, not per-request
token usage; see [Known limitations](limitations.md#usage). Source selection,
caching, and timeouts are configured with `usage_api` and `[usage]`; see
[Configuration](configuration.md#upstream-usage).

Optional query parameters:

| Query   | Values             | Notes                                                                                                                                              |
| ------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `range` | `7d`, `30d`, `90d` | Default `30d`. Used only by the `opencode-console` source; other sources ignore it. An invalid value returns HTTP `400` with code `invalid_range`. |

The response is HTTP `200` even when individual providers fail:

```json
{
  "object": "usage",
  "generated_at": "2027-01-02T06:00:00.000Z",
  "data": [
    {
      "provider": "opencode-go",
      "kind": "auto",
      "source": "opencode-go",
      "status": "ok",
      "fetched_at": "2027-01-02T06:00:00.000Z",
      "usage": {
        "windows": [
          {
            "id": "rolling",
            "label": "rolling",
            "percent": 0,
            "status": "ok",
            "resets_at": "2027-01-02T11:14:59.000Z"
          }
        ]
      }
    }
  ]
}
```

- `data` has one entry per configured provider with a usage source, in provider
  config order. Providers without a usage source, including `usage_api = "none"`,
  are omitted.
- `object` is always `"usage"` and `generated_at` is the request time.
- `provider`, `kind`, and `source` identify the configured provider and its
  selected usage source: `opencode-go`, `opencode-console`, `openrouter`,
  `deepseek`, or `moonshot`.
- `status` is `"ok"` or `"error"`. `fetched_at` is when the fetch completed (for
  an error, when the failure was observed); a cached success keeps its original
  `fetched_at`.
- An `"ok"` entry carries `usage` (source-specific, below). A `"error"` entry
  carries no `usage`; it carries `error: { status, type, code, message }`.
  Errors are isolated per provider, so one provider failing never fails the
  endpoint. A missing upstream API key is reported as an error entry with code
  `upstream_api_key_missing` without calling the upstream.

An error entry looks like:

```json
{
  "provider": "openrouter",
  "kind": "openai-chat",
  "source": "openrouter",
  "status": "error",
  "fetched_at": "2027-01-02T06:00:00.000Z",
  "error": {
    "status": 500,
    "type": "server_error",
    "code": "upstream_api_key_missing",
    "message": "Upstream API key is not configured: environment variable OPENROUTER_API_KEY for provider \"openrouter\""
  }
}
```

### `opencode-go`

Quota windows from the OpenCode Go usage API. Windows are ordered `rolling`,
`weekly`, `monthly`, then any additional upstream windows, which are kept.
`label` is the upstream label, falling back to the window `id`; `percent` is
clamped to `0`–`100`; `status` is the upstream status or derived
(`rate-limited` at 100, otherwise `ok`); `resets_at` is an ISO timestamp or
`null`. Windows without a usable percent are dropped, and a response with no
usable windows is an error.

```json
{
  "windows": [
    {
      "id": "rolling",
      "label": "rolling",
      "percent": 0,
      "status": "ok",
      "resets_at": "2027-01-02T11:14:59.000Z"
    }
  ]
}
```

### `opencode-console`

Usage for the requested `range` (default `30d`) from the OpenCode Console export:
aggregate `totals` plus one `by_model` row per provider and model, sorted by
provider then model. `cost_usd` is derived from `cost_micro_cents`
(`1 USD = 100000000` micro-cents). An export with only a header yields zero
totals and an empty `by_model` array.

```json
{
  "range": "30d",
  "totals": {
    "requests": 1,
    "input_tokens": 205,
    "output_tokens": 170,
    "cache_read_tokens": 0,
    "cache_write_5m_tokens": 0,
    "cache_write_1h_tokens": 0,
    "cost_micro_cents": 13275,
    "cost_usd": 0.00013275
  },
  "by_model": [
    {
      "provider": "opencode-go",
      "model": "deepseek-v4.1-flash",
      "requests": 1,
      "input_tokens": 205,
      "output_tokens": 170,
      "cache_read_tokens": 0,
      "cache_write_5m_tokens": 0,
      "cache_write_1h_tokens": 0,
      "cost_micro_cents": 13275,
      "cost_usd": 0.00013275
    }
  ]
}
```

### `openrouter`

Spend and credits in USD from OpenRouter's key and credits endpoints. `spend`
contains `currency` plus only the usage and limit fields the upstream reports;
`limit` and `limit_remaining` preserve `null`, and `limit_reset` is a string or
`null`. `credits` includes `total_credits` and `total_usage`, plus optional
`grant_credits` and `grant_usage`. The two requests run in parallel; if only one
succeeds, the available part is returned with status `"ok"`.

```json
{
  "spend": {
    "currency": "USD",
    "usage": 25.5,
    "usage_daily": 25.5,
    "usage_weekly": 25.5,
    "usage_monthly": 25.5,
    "byok_usage": 0,
    "byok_usage_daily": 0,
    "byok_usage_weekly": 0,
    "byok_usage_monthly": 0,
    "limit": 100,
    "limit_remaining": 74.5,
    "limit_reset": "monthly"
  },
  "credits": {
    "currency": "USD",
    "total_credits": 100.5,
    "total_usage": 25.75
  }
}
```

### `deepseek`

Prepaid balances from DeepSeek's user balance API. Numeric fields are normalized
to numbers and missing numeric fields are omitted; `is_available` is included
when reported.

```json
{
  "is_available": true,
  "balances": [
    {
      "currency": "CNY",
      "total_balance": 110,
      "granted_balance": 10,
      "topped_up_balance": 100
    }
  ]
}
```

### `moonshot`

Balance from Moonshot's user balance API, normalized to a single USD balance
entry. Missing balance fields are omitted.

```json
{
  "balances": [
    {
      "currency": "USD",
      "available_balance": 100,
      "voucher_balance": 0,
      "cash_balance": 100
    }
  ]
}
```

## Errors

Errors use the OpenAI-compatible error envelope:

```json
{
  "error": {
    "message": "The model 'missing' does not exist or is not configured in ModelMadoguchi.",
    "type": "invalid_request_error",
    "param": null,
    "code": "model_not_found"
  }
}
```

HTTP status codes include `400` invalid request, `401` authentication failure,
`404` unknown model or endpoint, `499` client closed request, `500`
configuration or internal error, `502` upstream failure or invalid response,
`503` unavailable model catalog, and `504` upstream timeout. Upstream errors may
preserve the provider's HTTP status.

Error codes include `invalid_api_key`, `invalid_range`, `model_not_found`,
`not_found`, `previous_response_not_found`, `unsupported_operation`,
`unsupported_model_operation`, `catalog_unavailable`,
`catalog_metadata_unavailable`,
`upstream_api_key_missing`, `upstream_timeout`, `upstream_unreachable`,
`upstream_invalid_response`, `upstream_invalid_json`, `upstream_invalid_stream`,
`upstream_stream_error`, `upstream_empty_body`, `response_failed`,
`stream_incomplete`, and `client_closed_request`.
