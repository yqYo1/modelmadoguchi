# Multi-stage OCI image for ModelMadoguchi.
#
# Every image reference is fully qualified (registry + repository) so the same
# Dockerfile builds unchanged with both Docker and Podman: Podman does not
# apply Docker's implicit docker.io short-name resolution. The image tags are
# also pinned by digest for reproducible builds.
#
# Build with either engine:
#   docker build -t modelmadoguchi:local .
#   podman build -t modelmadoguchi:local .

# --- builder: Nix builds the compiled Bun executable -------------------------
FROM docker.io/nixos/nix:2.34.9@sha256:53b5ec518b696373829ea305c3c07a8c870113e44648c88ec484ef078550fd4f AS builder

WORKDIR /src
# Local state and secrets are excluded by .dockerignore.
COPY . .

# The image sets sandbox=false; pass it explicitly so unprivileged Docker and
# Podman builders do not depend on user namespaces. `--accept-flake-config`
# trusts the flake's Cachix substituter settings.
RUN nix build \
      --no-link \
      --print-out-paths \
      --no-update-lock-file \
      --no-write-lock-file \
      --accept-flake-config \
      --option sandbox false \
      --extra-experimental-features 'nix-command flakes' \
      .#container-payload > /tmp/out \
 && install -Dm755 "$(cat /tmp/out)/bin/modelmadoguchi" /out/modelmadoguchi

# --- runtime: distroless base (glibc + CA certificates), non-root ------------
FROM gcr.io/distroless/base-debian12:nonroot@sha256:7f0c72cd138b442ae0deeb69c08b1acf5525439ba251a49ad93c320a061567e5

LABEL org.opencontainers.image.title="ModelMadoguchi" \
      org.opencontainers.image.description="A small LLM/model reverse proxy for multi-provider routing" \
      org.opencontainers.image.source="https://github.com/yqYo1/modelmadoguchi" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /etc/modelmadoguchi
COPY LICENSE /usr/share/doc/modelmadoguchi/LICENSE
COPY --from=builder /out/modelmadoguchi /usr/local/bin/modelmadoguchi

# The default config path is inside the image; mount a config file there or
# pass `--config` to override it. The default command binds all interfaces so
# published container ports work; `server.host` from the config is used only
# when the caller overrides the command without `--host`.
#
# Bun 1.4.x runs Bun.serve in development mode unless NODE_ENV=production, so
# set it explicitly for production behavior.
ENV NODE_ENV=production
ENV MODELMADOGUCHI_CONFIG=/etc/modelmadoguchi/modelmadoguchi.toml
EXPOSE 8787
STOPSIGNAL SIGTERM
USER nonroot:nonroot

ENTRYPOINT ["/usr/local/bin/modelmadoguchi"]
CMD ["--host", "0.0.0.0"]
