# Known limitations

These are current limitations and compatibility caveats. They describe the
present state, not a roadmap.

## Routing

- Fallback routing is not implemented; only the first resolved target is used.
  No fallback config key is accepted yet; an unknown key is warned and ignored.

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
- `/v1/embeddings` is available for `openai-chat` and `google` provider kinds
  only.

## Interface

- No web UI; the HTTP API and `/healthz` are the interface.
- Only TOML configuration is supported.
