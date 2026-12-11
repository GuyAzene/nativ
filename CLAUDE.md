# Nativ: notes for Claude Code

A public transport app for Israel (a cleaner, faster Moovit). Solo project.
Read README.md for the map of the repo; this file is the rules.

Nativ is being rebuilt from scratch (December 2026). The old design (OTP,
the curation layer, the old Dokploy stack, the nightly job) is at the tag
`old-design`, as a source of ideas only. Don't copy its fixes; understand
the problem and design again.

## Rules

- **Every piece has a reason.** Every table, file and service gets a
  one-sentence reason, written next to it (a README row, a comment). If a
  piece has no reason, it doesn't go in. Guy must be able to follow every
  change.
- **No new infrastructure** (services, databases, tooling) without asking
  Guy. Today that means Postgres and MOTIS (`motis/`), both in Docker on
  Guy's Mac (`compose.yml`), and the API (`api/`) on guy-cloud, deployed by
  Dokploy behind a Cloudflare tunnel.
- **Routing is static only for now.** The only live data is `api/` passing
  MoT's SIRI arrivals through; nothing keeps it, and there is no history. The
  Tel Aviv weekend feed and fares come later.
- **MoT's current feed only** (`israel-public-transportation.zip`). MoT says
  the new format (`Gtfs_10_days.zip`) is for testing only; that work lives in
  `db/beta/`, on its own database, never `nativ`.
- **MoT's data is loaded as is** into the `raw` schema. Fixes belong in the
  clean layer, as named rules in `clean.rules`, each with its reason.
  `db/FEED.md` lists what's wrong in the data.
- **Lines are identified by route_id, never by the number on the bus.** The
  same sign ("6") belongs to many unrelated routes. A line is its catalog
  code (מק"ט) plus direction, from `route_desc` (`11952-1-#`).
- **SQL**: hand-written and parameterized. No ORM. Time any new query with
  `EXPLAIN (ANALYZE, BUFFERS)`.
- **Keep the app's JSON stable.** The app decodes `/plan`, `/stops` and
  `/lines` (`apps/ios/NativCore/Sources/NativCore/Models/`). If a response
  has to change, change NativCore in the same commit and run
  `swift run NativCoreCheck`. Otherwise leave `apps/ios` alone.
- **Secrets.** Never read, print or copy a real `.env`, `*.env.bak` or
  `.infisical-auth.env`. Only `*.env.example` files are committed.
- **Never commit** a folder's `data/` (its downloads and built data, kept
  next to the code that makes them), `quality/research/`, feed zips,
  database files or logs.
- **No em dashes in user-facing text and docs.** Use commas, periods or
  parentheses. Hebrew stop and line names stay verbatim.
- **Commit only when Guy asks.** Never push or merge without his decision.

## Route quality

Measured, not eyeballed, with `quality/` (see its README): routes that both
Moovit and Google show, cards they show too, and nonsense cards. Moovit is
the standard: a nonsense rule that flags Moovit's own choices is wrong. The
bar is `quality/captures/2026-12-09.baseline.jsonl`, the old system on the
test date: 42 of 57 agreed routes, 70 of 100 cards that Moovit or Google
also show, 4 of 100 cards nonsense.

Never write routing logic that copies a test rule: the score improves and
proves nothing. Explain every difference from Moovit and Google by a real
cause in the data or the algorithm.
