# Architecture map (diagram-as-code)

The living map of the Nativ system. Source is D2 (`*.d2`); the committed `*.svg`
are rendered from it. **The `.d2` files are the source of truth — edit them, not
the SVGs.**

| File | View | Answers |
|------|------|---------|
| `topology.d2` | Containers + network | Who runs where, ports, **who controls whom** (request / ops / ingest edges) |
| `dataflow.d2` | Sources → storage → API | Where data comes from, how it's ingested, who serves it |
| `pipeline.d2` | The `POST /plan` curation | The 14 ordered enrichment stages (the part that's hard to hold in your head) |
| `secrets.d2` | Config + secrets | Which env-var lives where (.env / Infisical / Cloudflare) and who consumes it (names only, never values) |

## Render
```bash
make diagrams          # infra/diagrams/*.d2 -> *.svg   (needs: brew install d2)
```

## Keep it honest
Update the relevant `.d2` and re-run `make diagrams` whenever you:
- add/remove/rename a container or change a port (`topology`)
- add a data source or change the ingest path (`dataflow`)
- add/reorder a `/plan` stage in `plan-otp.ts` (`pipeline`)
- add a secret or move where it lives (`secrets`)

CI / a Kestra "docs" flow re-renders and fails if the committed SVG drifts from
the `.d2` source, so the map can't silently go stale (see Workstream A1/B).
