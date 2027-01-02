# Getting started

This page gets ModelMadoguchi running locally and sends a first request.

## Requirements

- Nix with flakes enabled on Linux (recommended; the flake provides the pinned
  toolchain and targets `default-linux`), or
- Bun, if you already have it installed and want to run from source without Nix.
- Docker or Podman, optionally, to build and run the
  [container image](container.md).

With Nix, `nix develop` provides Bun and the other development tools. If Bun is
already installed, you can skip `nix develop`.

## Run from source

```sh
# With Nix (Linux): enter the pinned toolchain
nix develop

# If Bun is already installed, skip `nix develop` and run the rest directly.
bun install --frozen-lockfile
cp modelmadoguchi.example.toml modelmadoguchi.toml
# edit modelmadoguchi.toml (downstream API keys, providers, models)

export OPENAI_API_KEY=sk-...
# export ANTHROPIC_API_KEY=...
# export GEMINI_API_KEY=...

bun run start
```

The proxy listens on `http://127.0.0.1:8787` by default. The example config maps
the `fast` alias to `openai/gpt-4o-mini` and uses the downstream key
`change-me-downstream-key`.

## First requests

Chat Completions:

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
  -d '{"model":"fast","input":"Hello"}'

# pass the returned "id" as "previous_response_id" on the next request
```

Embeddings:

```sh
curl http://127.0.0.1:8787/v1/embeddings \
  -H 'Authorization: Bearer change-me-downstream-key' \
  -H 'Content-Type: application/json' \
  -d '{"model":"openai/text-embedding-3-small","input":["hello","world"]}'
```

Health check:

```sh
curl http://127.0.0.1:8787/healthz
```

## Run with Nix

```sh
nix build
./result/bin/modelmadoguchi --config ./modelmadoguchi.toml
# or
nix run . -- --config ./modelmadoguchi.toml
```

## Run with a container

The repository builds a minimal distroless OCI image with Docker or Podman. See
[Container image](container.md) for build and run commands, configuration, and
image behavior.

## Next steps

- [Configuration](configuration.md): TOML reference, providers, aliases,
  discovery, and authentication.
- [API](api.md): endpoints, upstream formats, and errors.
- [Container image](container.md): build and run the minimal OCI image.
- [Development](development.md): checks, coding standards, dependency updates,
  and Git workflow.
- [Known limitations](limitations.md): caveats before relying on a feature.
