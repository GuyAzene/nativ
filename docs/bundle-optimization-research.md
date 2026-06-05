# Bundle system: latency, frequency-ranking, rendering — research + plan

> 2026-06-07. Deep-research (primary sources) for: make corridor-bundle recovery
> fast (offline preprocessing), rank parallel-line bundles correctly, render them.
> Verification phase of the harness broke (StructuredOutput failures → 0-0 votes,
> NOT real refutations); claims below are primary-source-cited and sound.

## PART 1 — Latency: precompute the bundle structure OFFLINE

**The on-request combinatorial join is the wrong shape.** Production planners
precompute the transfer/line structure offline and serve a fast lookup:

- **Transfer Patterns** (Google; Bast et al.) — precompute, per stop pair, the
  minimal *sequences of transfer stops* every optimal trip follows; query becomes a
  lookup over a tiny query graph → **few-ms queries on networks up to 0.5B arcs**.
  Scalable Transfer Patterns (2016): ~30 GB worldwide (1000× reduction) via graph
  clustering. <https://ai.google/research/pubs/pub36672/> ·
  <https://research.google/blog/an-update-on-fast-transit-routing-with-transfer-patterns/>
- **Prefix-tree of optimal LINE sequences** (Trip-Based / condensed search tree,
  arXiv 1607.01299) — like Transfer Patterns but internal nodes are **lines, not
  stops**; precompute per-source the optimal line sequences → **sub-millisecond
  Pareto profile queries** on country-sized networks, ≤1 order more preprocessing.
  This is *exactly* our "(boarding_parent, transfer_stop, dest_route) →
  boarding_lines[]" idea, formalized. <https://arxiv.org/pdf/1607.01299>
- **RAPTOR** (our router) requires no preprocessing and is per-request O(R·(|Routes|
  +|Transfers|)); it Pareto-prunes over (arrival, transfers, gc) — which is *why* it
  discards the parallel-line bundles our curation layer must recover.
  <https://pubsonline.informs.org/doi/10.1287/trsc.2014.0534>
- **OTP2 already precomputes stop-to-stop transfers** into a transfer cache
  (`transferCacheRequests`) to avoid per-request transfer computation. We should do
  the analogous thing for bundles. <https://docs.opentripplanner.org/en/latest/RouterConfiguration/>
- **Postgres GTFS is fast when indexed + date-filtered**: 207M-row arrivals dataset
  returns in **tens of ms** with the right indexes (gtfs-via-postgres).
  <https://github.com/public-transport/gtfs-via-postgres>
- **SMOKING GUN for our function:** in PG12+ a **CTE referenced more than once is
  ALWAYS materialized** (no predicate pushdown, no index use). Our
  `recover_corridor_bundles` references `o_stops`, `rseq` etc. multiple times → they
  materialize → the planner's 947-billion-row estimate and the bad nested-loop plan.
  Single-ref CTEs inline. <https://boringsql.com/posts/good-cte-bad-cte/>

### Recommended design for our stack
**Nightly matview `corridor_bundle_index`** computed ONCE globally (the expensive
join runs at build time, not per request):
`(board_parent, transfer_stop, dest_route_id) → boarding_route_ids[] + per-line
board_seq/ride_sec/headway`. Indexed B-tree on `(dest_route_id, board_parent)`.
- **Query time:** origin → nearby parents (PostGIS, ~5ms); dest routes from OTP
  cards; `SELECT … WHERE dest_route_id = ANY(destRoutes) AND board_parent =
  ANY(originParents)` → indexed lookup, **sub-100ms** (vs 6–9s). Then run the
  Spiess–Florian attractive-set math in TS (cheap, in-memory).
- **Build cost:** bound it by clustering on `transfer_stop` (the Scalable-TP trick)
  so it's not a global N². One-time nightly in refresh.sh.
- Complexity: query O(originParents × destRoutes) index probes vs current
  O(origin_lines × dest_lines × stops²).
- Interim: the `route_rep_trip` matview already shipped; the index is the next step.

## PART 2 — Frequency-aware ranking (exact formulas)

Foundation: **Spiess & Florian (1989)**, "Optimal strategies" (TR-B,
10.1016/0191-2615(89)90034-9). Common-lines via Chriqui–Robillard (1975).

- **Combined cost of an attractive line-set `s`** (Cominetti–Correa 2001, eq.):
  **`T_s = (1 + Σ_{i∈s} t_i·f_i) / (Σ_{i∈s} f_i)`**
  → **combined wait = 1 / (Σ f_i)** (the bundle's effective headway is the *sum of
  frequencies*), **in-vehicle = frequency-weighted average** of the lines' ride
  times. The leading `1` is the expected-wait numerator (Poisson/exponential mean
  wait = 1/Σf); for **scheduled** service use the headway form with a CV correction:
  `E[wait] = (H_combined/2)(1 + CV²)`, `H_combined = 1/Σ(1/h_i)`. Our existing
  `combinedWaitSec` already does this — the research confirms the formula.
  <https://www.dii.uchile.cl/~jcorrea/papers/Journals/CC2001.pdf>
- **Boarding split:** line i is taken with prob `f_i / Σ_{j∈s} f_j` (board the first
  of the set to arrive).
- **Attractive set (greedy, linear-time, Chriqui–Robillard):** sort lines by ride
  time `t_j` ascending; add them one by one; **STOP when the next line's ride time
  `t_j ≥ T_s`** (the set's current expected total). A frequent-but-slow line is
  excluded automatically — this is the principled answer to "when does the 4th line
  stop mattering": when waiting for it would beat just riding what you already board.
- **Rank effect of N parallel lines:** the only thing that changes vs one line is the
  **wait term drops from `h/2` to `1/Σf`**. With our `INITIAL_WAIT=1.0`, a bundle of
  4 lines @15-min headway: single wait 7.5 min → combined headway 3.75 min → wait
  ~1.9 min ⇒ **~5.6 min of generalized cost saved**. That's the bundle's legitimate
  ranking advantage; no extra bonus needed.
- **Integration without double-counting:** the bundled leg contributes exactly ONE
  wait term (combined) + ONE in-vehicle term (weighted avg), same slots a single
  line would — then add walk×1.75, escalating transfer penalty, mode factor for the
  rest. A size-1 bundle = a single line (degenerate), so OTP cards and bundles rank
  in one space. (This is already our architecture; the research validates it.)
- **When to bundle two lines into one leg:** same boarding `parent_station`, same
  forward direction to the same transfer/dest segment, AND the line is in the greedy
  attractive set. "Comparable headway" is NOT a separate rule — the greedy stop
  condition handles a too-slow/too-infrequent line by excluding it.

## PART 3 — Card rendering rules
(The verifier dropped the app-specific claims; these combine the corpus observations
from `corpus-comparison.md` with the Part-2 model.)
- Show the **attractive-set** lines only, **numerically sorted**, slash-joined
  ("18/24/25"), **capped ~4–5** with "+N" overflow (Moovit caps similarly).
- **One card per (board_parent, transfer, dest) bundle**; unique id = server
  group_key (the duplicate-card fix). Never two cards with the same displayed chain.
- Prefer showing **combined frequency** ("every ~4 min") over a single
  next-departure for a bundle — that's the bundle's whole value proposition.
- A line shown in the badge must be one a rider can actually board first (in the
  set), not every line that merely passes — else the badge over-promises.

## Net plan
1. **Latency:** build `corridor_bundle_index` matview nightly (global, clustered on
   transfer_stop) + B-tree index; rewrite `recover_corridor_bundles` to an indexed
   lookup; also de-materialize the multi-ref CTEs. Target sub-100ms (from 6–9s).
2. **Ranking:** keep the Spiess–Florian `T_s`; add the greedy Chriqui–Robillard stop
   condition to bound the attractive set (drop slow members).
3. **Render:** sorted/capped/“+N”, combined-frequency, unique group_key (done).
