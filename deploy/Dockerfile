# syntax=docker/dockerfile:1
# Multi-arch note: buildx builds both stages per-platform; the singbox stage
# resolves TARGETARCH natively (amd64/arm64 release artifacts exist for both).
#
# Stage 1: build the frontend + compile the panel into a single binary with
#          the frontend embedded (no runtime file dependencies).
# Stage 2: download the official sing-box release, pinned to
#          ARG SINGBOX_VERSION with a sha256 checksum verify (no in-image
#          downloads at runtime; the image is self-contained).
# Stage 3: minimal runtime — panel binary + sing-box binary + a /data volume.
FROM oven/bun:1 AS build
WORKDIR /app

COPY package.json bun.lock ./
COPY web/package.json web/
COPY panel/package.json panel/
RUN bun install --frozen-lockfile

COPY scripts/ scripts/
COPY web/ web/
COPY panel/ panel/

# build web/dist -> embed into panel/src/web-dist.ts -> bun --compile
# GIT_SHA is baked into the binary so /api/version reports 0.4.0+<sha>;
# ci-main.yml passes it so the image's sha tag matches exactly (local
# builds fall back to `git rev-parse` when the tree is a git checkout).
ARG GIT_SHA=
RUN if [ -n "$GIT_SHA" ]; then bun scripts/precompile.ts --git-sha "$GIT_SHA"; else bun scripts/precompile.ts; fi

# Stage 2: fetch sing-box (arch via TARGETARCH, pinned version + checksum).
# Update SINGBOX_VERSION together with panel/src/singbox/remote-deploy.ts
# (SINGBOX_VERSION) and the install steps in .github/workflows/*.yml.
FROM debian:bookworm-slim AS singbox
ARG TARGETARCH
ARG SINGBOX_VERSION=1.14.9
WORKDIR /tmp/sb

# Checksums from the official GitHub release (assets carry a sha256 digest).
# amd64: sing-box-1.14.9-linux-amd64.tar.gz
# arm64: sing-box-1.14.9-linux-arm64.tar.gz
ARG SINGBOX_SHA256_AMD64=24cadd90f6907ea0c5786a7dd61a3bfc1aa6b6fd0c4455fcf8737b57f6018f33
ARG SINGBOX_SHA256_ARM64=4b5430e10694163a03abe0781213a4e1d9120394c21b65edcd6337d1b3a0d505

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && case "$TARGETARCH" in \
         amd64) SB_SHA="$SINGBOX_SHA256_AMD64" ;; \
         arm64) SB_SHA="$SINGBOX_SHA256_ARM64" ;; \
         *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
       esac \
    && curl -fSL --retry 3 -o sb.tar.gz \
         "https://github.com/SagerNet/sing-box/releases/download/v${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}.tar.gz" \
    && echo "${SB_SHA}  sb.tar.gz" | sha256sum -c - \
    && tar -xzf sb.tar.gz \
    && install -m 755 "sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}/sing-box" /usr/local/bin/sing-box \
    && /usr/local/bin/sing-box version

# Stage 3: runtime
FROM debian:bookworm-slim
WORKDIR /app

ENV NODE_ENV=production \
    TOTORO_PORT=5800 \
    TOTORO_DATA_DIR=/app/data \
    TOTORO_SINGBOX_BIN=/usr/local/bin/sing-box

# ca-certificates: TLS from the panel; tini reaps zombies (incl. the
# supervised sing-box child process on container stop)
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/dist/totoro-panel /app/totoro-panel
COPY --from=singbox /usr/local/bin/sing-box /usr/local/bin/sing-box

EXPOSE 5800
VOLUME ["/app/data"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/totoro-panel"]
