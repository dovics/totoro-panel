# Totoro Panel

A web control panel for a Singapore-based proxy setup — unified management for
sing-box proxies: servers, inbounds, users, audit logs, and traffic stats.

## Tech Stack

| Layer | Choice |
|---|---|
| Backend | Bun + Hono v5 + Drizzle ORM (bun:sqlite) + zod |
| Frontend | React 19 + Vite + Tailwind v4 |
| Data | SQLite (WAL); secrets encrypted at rest with `TOTORO_MASTER_KEY` |
| Proxy core | sing-box (config render / check / apply, managed over SSH) |
| Auth | argon2id password hashing + HttpOnly SameSite=Strict session cookies |

## Repository Layout

```
panel/   Backend: API, DB, SSH integration, sing-box config pipeline
web/     Frontend: React SPA (login / dashboard / servers / settings...)
deploy/  Dockerfile + docker-compose (single-binary production image)
docs/    Operations manual: deployment, backup & restore, troubleshooting,
         key management, security checklist
scripts/ Build/embed scripts (precompile.ts, embed-web-dist.ts)
tools/   Local binaries such as sing-box (gitignored)
```

## Quick Start

Development:

```bash
cp .env.example .env   # set TOTORO_MASTER_KEY: openssl rand -base64 32
bun install
bun run dev            # panel on :5800 + frontend HMR on :5173
```

Production (single Docker container, frontend embedded into one binary):

```bash
cp .env.example deploy/.env   # set TOTORO_MASTER_KEY the same way
docker compose -f deploy/docker-compose.yml up -d --build
```

See [deploy/README.md](deploy/README.md) and [docs/OPERATIONS.md](docs/OPERATIONS.md) for details.

On first boot a random admin password is printed to the console; change it in
Settings after logging in. Add SSH servers on the Servers page (host aliases
from `~/.ssh/config` are supported) and run a connection test from there.

Common commands: `bun run test` / `bun run typecheck` / `bun run build` / `bun run dev`.

## Development Conventions

- Full typecheck: `bun run typecheck` (panel + web)
- Tests: `bun run test` (bun test in panel/)
- Commit messages in English, small commits, runnable at every step
- Business tables carry a `server_id` dimension (multi-server architecture)
