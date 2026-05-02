# Nativ — architecture

This document explains *why* the architecture looks the way it does. CLAUDE.md
covers the *what* for daily reference; this is the deeper context.

## Goals

1. **Match Moovit's routing quality.** Moovit's edge isn't algorithmic; it's data
   quality, walking graph augmentation, result ranking heuristics, and 14 years
   of crowdsourced corrections. Nativ won't beat Moovit on day one. The
   architecture is designed to let us close that gap incrementally rather than
   needing a rewrite when we do.

2. **No ads.** Architectural implication: we don't need analytics SDKs or ad
   networks. Convex for user state (their free tier is generous), Google Maps
   SDK is free for mobile rendering, Places API is the only meaningful third-party
   cost and we cache aggressively.

3. **Solo-dev sustainable.** No Kubernetes, no CI/CD pipelines yet, no separate
   staging environment. Mac as dev, guy-cloud as prod, git as the bridge.
   Upgrades to operational sophistication happen when there's a real problem
   they solve, not preemptively.

## The two-layer data model

Nativ has two fundamentally different data domains that get stored differently:

**GTFS data** (read-heavy, large, replaced wholesale every night):
- Lives in Postgres + PostGIS on guy-cloud
- Reproducible from the MoT feed in ~3 minutes
- Never user-mutable
- Refresh is destructive (DROP/CREATE/COPY), fine because nothing depends on
  per-row stability across refreshes

**User data** (write-heavy, small, never replaced):
- Lives in Convex
- User accounts, saved trips, search history, settings
- This is the data we never want to lose
- Reactive sync to client is the right primitive

Splitting these is critical. Convex would be wrong for GTFS (millions of rows,
spatial queries, full-text search). Postgres would be wrong for user data
(don't want to manage migrations on user-mutable schemas while solo).

## MOTIS (deployed) — and why not OTP2

MOTIS is now running on both Mac and guy-cloud. Same `docker-compose.yml`,
different `.env`. Israel-wide GTFS + OSM index built and serving routing
queries in ~60-150ms each, evaluating 1.0M+ trip calls per query.

Both engines implement RAPTOR. Both eat GTFS + OSM. The difference:

- MOTIS is C++, single binary, ~1-2 GB RAM for an Israel-sized graph
- OTP2 is Java, ~4-8 GB RAM for the same graph
- MOTIS graph builds in ~30s on M4 Pro and ~5-10 min on the A1 ARM;
  OTP2 takes ~10 min and ~30+ min respectively
- MOTIS has more rigorous algorithm research backing it (the team publishes papers)
- MOTIS powers Transitous (transitous.org), the most ambitious open-source
  transit routing project today
- OTP2 has 10x the Stack Overflow content

For our 24 GB shared guy-cloud box, MOTIS's lower memory is meaningful. OTP would
work but would cost us headroom for everything else (Postgres, n8n, Open WebUI,
Vaultwarden, eventually the API container).

## Cross-platform Docker (the UID gotcha)

MOTIS surfaced a problem that any community image with bind-mounted volumes
will hit on Linux: container UID ≠ host UID, and the container can't write to
the mounted directory.

The MOTIS image runs as `motis` (uid 100). guy-cloud's `data/` is owned by
the host user (uid 1002). On Linux, the container silently fails to write
the mount; on Mac, Docker Desktop's VirtioFS sharing papers over the
mismatch, so the bug is invisible during local dev.

The fix is a per-machine `.env` that maps the container user to the host
user, gitignored, generated on first run by `setup.sh` from `id -u` /
`id -g`:

```yaml
user: "${MOTIS_UID:-0}:${MOTIS_GID:-0}"
```

This pattern applies to anything else we containerize from a community image
with bind-mounted volumes. (Postgres dodged it because we extend an official
image where the data dir is a named uid 999 with its own ownership rules.)

## Why not Navitia

Multi-service architecture (Jormungandr + Kraken + Tyr + Mimirsbrunn). Operational
complexity not justified at our scale.

## Deploy model

- **Mac**: source-edits live here, runs local Postgres for development
- **GitHub**: source of truth for "what is the current code"
- **guy-cloud**: pulls from GitHub, runs production containers

Deploy = `git push` (Mac) + `git pull` (guy-cloud) + `docker compose up -d --build`
on whatever changed. No CI, no registry, no orchestration. This is intentional and
scales fine for solo dev / no users.

When to upgrade this model:
- First real user → consider monitoring (Sentry, Better Stack)
- Frequent deploy mistakes → consider GitHub Actions auto-pull
- Multiple developers → consider container registry + image tags

## Why pnpm workspaces (not Nx, not Bun)

- Nx: too heavy for 4-5 packages, opinions cost more than they save
- Bun workspaces: good but Expo + React Native have known resolver issues with Bun;
  not worth fighting
- pnpm: 15 lines of config, works perfectly with Expo, biggest community

We use Bun as the API *runtime* (fast, good DX). Different concern from package
management.

## Future state diagram

```
Mobile (Expo)
    ↓
TS API (Bun + Hono) ← Convex (user state)
    ↓                   ↓
MOTIS routing        (mobile reads Convex directly too)
    ↓
Postgres (GTFS data)
    ↑
Nightly cron pulls MoT GTFS feed
```

The mobile app talks to Convex *directly* for user state (saves a hop), and to
the TS API for everything that needs server-side compute (routing, search,
geocoding). The TS API talks to MOTIS, Postgres, and Google Places.

## Forward-looking: SIRI-SM live data

API access to MoT's SIRI-SM feed (Service Interface for Real-time Information —
Stop Monitoring) has been requested. Awaiting response.

When it arrives:
- Add `infra/siri-bridge/` — a SIRI-to-GTFS-RT translator service (something
  like `siri-gtfs-rt-bridge`), running as its own container.
- Add an `rt:` section to MOTIS config pointing at the bridge URL.
- MOTIS pulls GTFS-RT on a configured interval (default ~60s).
- Live arrivals, delays, cancellations integrated into routing automatically.

Until then:
- All routing is schedule-based only.
- TS API response shapes (Phase 3) should include a `realtime: false` field
  everywhere live data will eventually apply, so adding live data later is
  a value change, not a schema change.
- Mobile app shouldn't promise "real-time arrivals" yet.

## Open questions / future decisions

- **Realtime**: SIRI-SM API access requested from MoT, awaiting response.
  See "Forward-looking: SIRI-SM live data" above for the integration plan.
- **Atomic refresh**: Current refresh has ~90s window where queries fail. When
  there's a real API on top, upgrade to staging-schema swap pattern.
- **Translations**: `translations.txt` not yet imported. Add when mobile UI
  needs EN/AR names.
- **Walking graph quality**: Raw OSM is decent for Israel but missing some
  pedestrian shortcuts. May need crowd-sourced augmentation eventually.
- **Result ranking**: MOTIS gives us itineraries; ranking the top 3-5 is on us.
  This is where "matching Moovit" gets fought.
