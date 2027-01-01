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
reasoning/thinking passthrough, usage reporting, and request/response
translation across all four upstream formats.

Downstream request headers (for example `x-opencode-session`) are forwarded to
upstream requests by default, except reserved auth, cookie, body/encoding, and
hop-by-hop headers. Conditional header add/remove rules are configured with
`[[header_rules]]`; see
[Configuration](configuration.md#request-headers-and-header-rules).

## Request compatibility

Only a subset of OpenAI request fields is supported. Options that are recognized
but unsupported are rejected with a `400` error; do not assume other OpenAI
options are implemented. See [Known limitations](limitations.md) for examples
and provider-specific caveats.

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

Error codes include `invalid_api_key`, `model_not_found`, `not_found`,
`previous_response_not_found`, `unsupported_operation`,
`unsupported_model_operation`, `catalog_unavailable`,
`catalog_metadata_unavailable`,
`upstream_api_key_missing`, `upstream_timeout`, `upstream_unreachable`,
`upstream_invalid_response`, `upstream_invalid_json`, `upstream_invalid_stream`,
`upstream_stream_error`, `upstream_empty_body`, `response_failed`,
`stream_incomplete`, and `client_closed_request`.
