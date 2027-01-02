# Container image

The repository includes a multi-stage [`Dockerfile`](../Dockerfile) that builds
a minimal OCI image. The builder stage runs Nix (`docker.io/nixos/nix`) to
build the compiled binary; the runtime stage is distroless
`gcr.io/distroless/base-debian12:nonroot`, and the image adds only the compiled
binary and license to that base (which supplies glibc and CA certificates). The
final image has no shell, package manager, or Nix store, and runs as the
non-root `nonroot` user.

The same Dockerfile builds unchanged with Docker and Podman. Every base image is
fully qualified (`docker.io/...` or `gcr.io/...`) and pinned by tag and digest,
so Podman does not need short-name or registry configuration.

## Build

```sh
docker build -t modelmadoguchi:local .
# or
podman build -t modelmadoguchi:local .
```

The build needs network access: Nix fetches the pinned flake inputs and the
project's Cachix substituter, and the engine pulls the builder and distroless
images. Builds are native to the host architecture (Linux amd64 or arm64);
cross-architecture builds need emulation. The Nix builder stage is discarded
and does not contribute to the final image size.

## Run

Copy the example config and edit it:

```sh
cp modelmadoguchi.example.toml modelmadoguchi.toml
# edit modelmadoguchi.toml
```

Mount the config at the image's default path:

```sh
docker run --rm -p 8787:8787 \
  -v "$PWD/modelmadoguchi.toml:/etc/modelmadoguchi/modelmadoguchi.toml:ro" \
  -e OPENAI_API_KEY=sk-... \
  modelmadoguchi:local
```

The same command works with `podman run`. On SELinux hosts, add `,Z` to the
config mount (for example `:ro,Z`) so Podman relabels it. Under rootless Podman
the mounted file must be readable by the container's `nonroot` UID (65532);
files with the default `0644` mode are fine. The image sets
`MODELMADOGUCHI_CONFIG=/etc/modelmadoguchi/modelmadoguchi.toml` and its default
command is `--host 0.0.0.0`, so the published port works even when
`server.host` in the config is `127.0.0.1`.

To use another config path, override the command and include `--host 0.0.0.0`
(or set `server.host` in the config):

```sh
docker run --rm -p 8787:8787 \
  -v "$PWD/modelmadoguchi.toml:/config/modelmadoguchi.toml:ro" \
  -e OPENAI_API_KEY=sk-... \
  modelmadoguchi:local --config /config/modelmadoguchi.toml --host 0.0.0.0
```

Pass upstream API keys with `-e` or `--env-file`; set downstream keys in the
config or with `MODELMADOGUCHI_API_KEYS`. Do not bake a config file or secrets
into the image.

## Image behavior

- Default port: `8787` (`EXPOSE 8787`). Adjust `server.port` or pass `--port`.
- Default config path: `/etc/modelmadoguchi/modelmadoguchi.toml`.
- Runtime mode: `NODE_ENV=production`, so `Bun.serve` uses production behavior
  instead of development error pages or source maps.
- User: `nonroot:nonroot` (UID/GID 65532).
- Health check: `GET /healthz`. The image has no shell or curl, so it does not
  define a `HEALTHCHECK`; probe it from the host or orchestrator.
- A read-only root filesystem works: use `docker run --read-only ...` or
  `podman run --read-only ...`.
- The image runs the compiled JIT executable; AOT (`bun compile` / `--aot`) is
  not used. Throughput is lower for the first few seconds after startup while
  hot functions tier up, so `/healthz` readiness does not mean the JIT is fully
  warm. See [Architecture](architecture.md) for the runtime policy.
- The server keeps `previous_response_id` state in memory; it is lost when the
  container is replaced. No writable volume is required.

## Updating the base images

The `FROM` lines in the Dockerfile pin both a tag and a digest. Update the tag
and digest together for `docker.io/nixos/nix` and
`gcr.io/distroless/base-debian12:nonroot`. The container payload targets Linux
amd64 and arm64. Distroless `base` provides glibc and CA certificates; Bun's
runtime is dynamically linked against glibc, so the `static` distroless variant
is not used.

For development checks, see [Development](development.md#container-image).
