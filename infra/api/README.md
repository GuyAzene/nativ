# API container — deploy config

Runs the Bun + Hono + Zod API (built from `apps/api/`) on port 3000. This dir holds
only the deploy wiring; the source + its README live in `apps/api/`.

- **Image:** `oven/bun:1.2-alpine` (Bun ≥ 1.2 is required — `bun:sql`, the Postgres
  client, was added in 1.2).
- **Network:** joins `nativ-network`; reaches `postgres:5432` and `otp2:8080` by name.
- **Port:** `${API_HOST_BIND:-127.0.0.1}:${API_HOST_PORT:-3000}:3000` (loopback by
  default; set `API_HOST_BIND=0.0.0.0` to reach it over a private network).
- **`warmup.sh`** — fires a spread of ODs post-deploy so the first real query isn't a
  cold-start (`make api-deploy` runs it).

**Config:** `infra/api/.env` — `POSTGRES_PASSWORD` + `MOT_SIRI_*` are secrets (Infisical
in prod); the rest (`PG*`, `OTP2_URL`, `API_HOST_*`, …) is config. See `docs/SECRETS.md`.

**Endpoints + the `/plan` pipeline:** `docs/SYSTEM_MAP.md` §5 · interactive explorer at `/docs`.
