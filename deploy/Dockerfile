# syntax=docker/dockerfile:1
# Multi-arch note: the final stage uses Bun's official image; change the
# platform suffix when building for arm64 (oven/bun:1-debian works there too).
#
# Stage 1: build the frontend + compile the panel into a single binary with
#          the frontend embedded (no runtime file dependencies).
# Stage 2: minimal runtime — just the binary + a /data volume.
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
RUN bun scripts/precompile.ts

# Stage 2: runtime
FROM debian:bookworm-slim
WORKDIR /app

ENV NODE_ENV=production \
    TOTORO_PORT=5800 \
    TOTORO_DATA_DIR=/app/data

# ca-certificates: sing-box downloads / TLS from the panel; tini reaps zombies
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/dist/totoro-panel /app/totoro-panel

EXPOSE 5800
VOLUME ["/app/data"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/totoro-panel"]
