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

## Why MOTIS over OTP2

Both implement RAPTOR. Both eat GTFS + OSM. The difference:

- MOTIS is C++, single binary, ~1-2 GB RAM for an Israel-sized graph
- OTP2 is Java, ~4-8 GB RAM for the same graph
- MOTIS graph builds in ~2 min; OTP2 in ~10 min
- MOTIS has more rigorous algorithm research backing it (the team publishes papers)
- MOTIS powers Transitous (transitous.org), the most ambitious open-source
  transit routing project today
- OTP2 has 10x the Stack Overflow content

For our 24 GB shared guy-cloud box, MOTIS's lower memory is meaningful. OTP would
work but would cost us headroom for everything else (Postgres, n8n, Open WebUI,
Vaultwarden, eventually the API container).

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

## Open questions / future decisions

- **Realtime**: MoT publishes a SIRI-SM feed for live vehicle positions and
  delays. Requires API key (in progress). Will integrate as GTFS-RT into MOTIS
  when available.
- **Atomic refresh**: Current refresh has ~90s window where queries fail. When
  there's a real API on top, upgrade to staging-schema swap pattern.
- **Translations**: `translations.txt` not yet imported. Add when mobile UI
  needs EN/AR names.
- **Walking graph quality**: Raw OSM is decent for Israel but missing some
  pedestrian shortcuts. May need crowd-sourced augmentation eventually.
- **Result ranking**: MOTIS gives us itineraries; ranking the top 3-5 is on us.
  This is where "matching Moovit" gets fought.
