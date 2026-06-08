# Postgres + PostGIS — the GTFS database

The data layer: the national MoT GTFS (+ the Tel Aviv weekend feed, merged in),
~12M `stop_times`, plus all derived objects (headway, reliability, ETA, vehicle
archive). Refreshed nightly (orchestrated by a Dokploy Scheduled Task → `refresh.sh`).

- **`Dockerfile`** — `postgres:16-bookworm` + PostGIS apt packages (no native ARM
  `postgis/postgis` image exists, so we extend the official one).
- **`refresh.sh`** — the full pipeline: download the MoT feed → BOM-strip → `schema.sql`
  → `import.sql` → `post_import.sql` → SQL sidecars → TLV merge → **chain the OTP2 graph
  rebuild**. `SKIP_OTP_REBUILD=1` stops before the rebuild (Kestra validates in between).
- **`tlv-*.sql` / `tlv-refresh.sh`** — the TLV Busofash (weekend/Shabbat) feed, reconciled
  by `stop_code` + geometry and merged into the national `public.*` tables.
- **`schema.sql` / `import.sql` / `post_import.sql`** + the derived `*.sql` (shapes, headway,
  seg_runtime, rt_eta, corridor_bundles, dest_lines, …).

**Config:** `infra/postgres/.env` (`POSTGRES_PASSWORD` is a secret → Infisical in prod;
PG tuning is optional config). See `docs/SECRETS.md`.

**Full schema + functions:** `docs/SYSTEM_MAP.md` §3.
