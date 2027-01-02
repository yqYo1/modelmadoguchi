# ModelMadoguchi

ModelMadoguchi is a small LLM/model reverse proxy for multi-provider routing,
built with Bun + TypeScript + Hono. It exposes OpenAI-compatible HTTP APIs to
clients and translates each request, response, and stream into the configured
upstream provider's wire format.

## Capabilities

- Downstream APIs: Chat Completions, Responses, Embeddings, and Models.
- Upstream formats: `openai-chat`, `openai-responses`, `anthropic`, `google`, and
  `auto` catalog-driven native routing (for example OpenCode Go).
- Features: streaming SSE, tool calling, image input, reasoning/thinking
  passthrough, and per-request token usage reporting.
- Routing: model aliases, direct `provider/model` addressing, and upstream model
  discovery.
- Usage: aggregated `GET /v1/usage` upstream quota, spend, and balance data for
  providers with a supported usage source.
- Configuration: TOML with a generated JSON Schema for editor validation.
- Authentication: downstream API keys and environment-based upstream
  credentials.
- Deployment: a compiled Nix binary and a minimal OCI container image for
  Docker and Podman.

## Documentation

Start with the [documentation index](docs/index.md).

- [Getting started](docs/getting-started.md)
- [API](docs/api.md)
- [Configuration](docs/configuration.md)
- [Architecture](docs/architecture.md)
- [Container image](docs/container.md)
- [Development](docs/development.md)
- [Known limitations](docs/limitations.md)

## License

[MIT](LICENSE)
