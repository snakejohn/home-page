# Beacon

Personal homepage navigation (Beacon Web MVP).

## Local run

From the repo root (Node >= 22.13, pnpm):

```bash
# 1) Install dependencies
pnpm install

# 2) Apply SQLite migrations (uses DATABASE_URL)
pnpm db:migrate

# 3) Start API (Node entry; requires AUTH_PEPPER)
pnpm dev:server

# 4) Start frontend (Vite)
pnpm dev:web
```

Or after migrate, run API + web together: `pnpm dev`.

Copy `.env.example` to `.env` (or export `AUTH_PEPPER`, optional `DATABASE_URL` / `PORT`) before starting the server.

Optional Node flags (set to `1` or `true` to enable; default off for plain-HTTP local/Docker):

- `COOKIE_SECURE` — set Secure on the session cookie (use when serving over HTTPS)
- `TRUST_PROXY` — trust `X-Forwarded-For` for client IP (only behind a trusted reverse proxy)

## Cloudflare Workers + D1 deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/snakejohn/home-page)

Beacon runs natively on **Cloudflare Workers + Static Assets + D1** (free tier friendly). Full bilingual/Chinese guide: [docs/cloudflare-deploy.md](docs/cloudflare-deploy.md).

### Option A: One-click button or Cloudflare Workers Builds (Git)

Click **Deploy to Cloudflare** above (or import the repo in Cloudflare Dashboard -> **Workers & Pages** -> **Create**):

- Cloudflare provisions D1 (`DB`) automatically and prompts for `AUTH_PEPPER` via `.dev.vars.example` + `package.json` `cloudflare.bindings`.
- Build command: `pnpm build`
- Deploy command: `pnpm run deploy` (verifies `AUTH_PEPPER` before any remote write, auto-bundles a provided `AUTH_PEPPER` via `--secrets-file` on initial deploy when the Worker has no remote secret yet, applies remote D1 migrations by binding name `DB`, deploys the Worker + Static Assets, and verifies `/api/health`).

### Option B: GitHub Actions (`.github/workflows/deploy-cloudflare.yml`)

Configure `CLOUDFLARE_API_TOKEN`, `AUTH_PEPPER` (and optional `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_D1_DATABASE_ID`) in repository Actions Secrets. Manual `workflow_dispatch` runs select targets as a paired environment set (`target_env`: `preview` or `production`, default `preview` + `dry_run=true`) so preview runs clear any inherited `wrangler.jsonc` `route` / `routes` and never inherit production's D1 `database_id`, custom domain, or health URL; set `CLOUDFLARE_DEPLOY=true` for automatic `production` deploys on push to `main`.

### Option C: Local CLI & local Workers dev

```bash
# Local Workers + local D1 preview
cp .dev.vars.example .dev.vars   # set a real AUTH_PEPPER (16+ random chars)
pnpm build
pnpm cf:migrate:local
pnpm cf:dev

# Default dry-run preview (no remote D1 or Worker mutations)
pnpm cf:deploy

# Execute isolated preview deploy (clears inherited production route/routes and never inherits production D1 ID or health URL)
pnpm cf:deploy --target preview --apply --create-db --sync-secrets

# Execute production deploy (preflights target coherence & AUTH_PEPPER, publishes via --secrets-file, and verifies /api/health)
pnpm cf:deploy --target production --apply --create-db --sync-secrets
```

`wrangler d1 migrations apply DB --remote` is the only migration path on Cloudflare; if it fails, stop the deploy rather than falling back to the Node `migrate()` path.

## Docker

The `Dockerfile` is a **multi-stage Alpine** image (build + runtime). Stage 1 installs deps and runs `pnpm build`; stage 2 is a fresh `node:22-alpine` runtime that serves the Node entry and static web assets. SQLite data lives on a volume at `/data`.

### Build & run (Compose)

```bash
cp .env.example .env   # set a strong AUTH_PEPPER (required)
docker compose up -d --build
```

App: `http://localhost:8080` (host port from `PORT`, default `8080`). Named volume `beacon-data` → container `/data`.

### Build image only

```bash
docker build -t beacon:mvp .
docker run --rm -p 8080:8080 \
  -e AUTH_PEPPER='your-long-random-secret' \
  -v beacon-data:/data \
  beacon:mvp
```

### Environment (container)

| Variable | Required | Notes |
|----------|----------|-------|
| `AUTH_PEPPER` | **Yes** | Process exits non-zero if missing. Compose fails fast if unset (`${AUTH_PEPPER:?...}`). |
| `DATABASE_URL` | No | Default in image: `file:/data/beacon.db` |
| `PORT` | No | Listen port inside container (default `8080`) |
| `COOKIE_SECURE` | No | Default off. Set `1`/`true` in production when browsers hit the app over HTTPS. |
| `TRUST_PROXY` | No | Default off. Set `1`/`true` only behind a trusted reverse proxy that overwrites client `X-Forwarded-For` (used for login rate-limit IP). |

For production behind TLS termination, enable both `COOKIE_SECURE` and `TRUST_PROXY` as appropriate for your edge; do not enable `TRUST_PROXY` on a host exposed directly to the internet.

## Useful scripts

| Script | Purpose |
|--------|---------|
| `pnpm dev` | API + web in parallel |
| `pnpm dev:server` | Node API only |
| `pnpm dev:web` | Vite frontend only |
| `pnpm db:migrate` | Apply SQLite migrations |
| `pnpm cf:dev` | Run local Cloudflare Workers + local D1 via workspace Wrangler |
| `pnpm cf:migrate:local` | Apply D1 migrations to local Wrangler D1 |
| `pnpm cf:migrate:remote` | Apply D1 migrations to remote Cloudflare D1 (`DB` binding) |
| `pnpm cf:dry-run` | Validate Worker bundle and Wrangler config locally |
| `pnpm cf:deploy` | Dry-run preview by default; pass `--apply` to validate secrets, migrate D1, and deploy |
| `pnpm cf:secret` | Upload `AUTH_PEPPER` from env or `.dev.vars` as a Worker secret |
| `pnpm typecheck` | Typecheck all packages |
| `pnpm lint:rules` | Static rules (no `db.transaction(`, no decorative unicode) |
| `pnpm test` | Unit tests across packages |
| `pnpm test:scripts` | Repo script tests (run after `pnpm --filter @beacon/web build` + `pnpm budget:gzip`, otherwise the real-dist assertions skip) |
| `pnpm budget:gzip` | Gzip size report + core JS / font budget gate; writes `apps/web/dist/gzip-report.json` |
| `pnpm smoke` | Node entry process smoke tests |
| `pnpm build` | Build all packages |

## Stack versions

Aligned with `DESIGN.md` §6 / `docs/beacon-web-mvp/tasks.md` 1.2 (resolved ranges as of this pin):

| Package | Range / pin | Notes |
|---------|-------------|--------|
| `drizzle-orm` | `0.45.1` (exact) | Pre-1.0; keep exact with kit |
| `drizzle-kit` | `0.31.4` (exact) | Pair with orm 0.45.x |
| `hono` | `^4.12.0` | Dual runtime (Workers + Node) |
| `@hono/node-server` | `^2.0.12` | v2 API-compatible with 1.x `serve` / `serveStatic` |
| `react` / `react-dom` | `^19.2.0` | |
| `vite` | `^8.1.5` | Stable 8.x published; requires Node `^20.19 \|\| >=22.12` |
| `@vitejs/plugin-react` | `^5.2.0` | Peer supports Vite 8 |
| `vitest` | `^3.2.4` | Kept on 3.2.x for `@cloudflare/vitest-pool-workers` (pulls vite 6 transitively for tests only) |

Vite 8 uses Rolldown; `manualChunks` still works for `vendor-react` / `dnd-kit` / `settings` / `setup`. A separate `vendor-query` chunk may merge into the app shell under Rolldown — migrate to `advancedChunks` later if budget scripts need a hard split.

See `PLAN.md` for milestones, environment details, and the same matrix.
