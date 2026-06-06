# Routing research — aggregated synthesis (3 sources, empirically resolved)

> Aggregates my own research + testing with two external reports (`report-oai55`,
> `report-k26`). Where the sources DISAGREE, I tested on our live OTP and recorded the
> result. Bottom line up front: **our visible-card bottleneck is our own curation, not
> OTP's candidate pool; the specific missing options are feed-data-bound (no block_id /
> transfers.txt); and the wholesale OTP "coverage profile" both reports lean on grows the
> raw pool but REGRESSES our reference ODs, so it's a net negative.**

## Contradictions between the two reports — resolved by testing

### 1. `groupSimilarityKeepOne` — the reports directly contradict each other
- **report-k26**: "0.99 is THE culprit; lower it to 0.85."
- **report-oai55**: "lowering makes grouping MORE aggressive; raise to 0.999."
- **TESTED → both wrong in different ways.** OTP **caps the value at 0.99** (`'p' is not
  between 0.01 and 0.99: 1.0` when I tried 0.999). Our baseline is already **0.99/0.95 —
  the loosest grouping OTP allows.** So grouping is NOT our limiter, it CANNOT be loosened
  further, and k26's "lower to 0.85" would make variety strictly WORSE (a 90km rail trunk
  at ~98% distance would then group all access-feeder variants and keep one). oai55 had the
  direction right but didn't know 0.99 is the ceiling. **Action: none — leave at 0.99/0.95.**

### 2. "Make OTP coverage-biased" (low boardCost, neutral wait, etc.) — oai55's thesis
- **TESTED the full profile** (`boardCost 500→180`, `transferPenalty 300→60`,
  `waitReluctance 0.95→1.0`, `RAIL/BUS 0.8/1.1→0.92/1.05`, dynamic window 90m floor):
  - Raw pool DID grow: T1 16→**23**, T2 10→**30**, T2r 7→**22**, T3 14→**22**, surfacing
    `61→rail`, `47/242/16`, more `347/24` departures. So oai55 is RIGHT that boardCost is
    the lever that widens the pool (not the cost-limit I'd tested alone earlier).
  - BUT the visible **cards did not increase** (T2r stayed **2** despite 22 raw) — our
    curation throws the extra away — AND the **reference ODs regressed**: REF1 3→1 card,
    **REF2 lost its train** (rail bias 0.8→0.92 stopped favouring rail). **Net negative.
    Reverted.**
- **Conclusion:** the OTP pool was never the binding constraint on what the rider SEES.
  Our post-engine curation is. Confirmed: 22 raw itineraries → 2 cards.

### 3. The interline `90→347` / dynamic-search-window bug (k26 §1.2, both on block_id)
- All three sources agree our feed has **no `block_id` and no `transfers.txt`** (verified:
  `trips.txt` header lacks block_id; no transfers.txt file). So OTP2's default-on
  `blockBasedInterlining` is moot and `90 BUS[347]` (same-vehicle, arr 10:39) is
  structurally impossible — even the richer 30-itinerary pool only produced `90/347` at
  11:00, never the 10:39 interline. **This is genuinely feed-data-bound.**
- k26's `dynamicSearchWindow minWaitTimeCoefficient 0.5→1.0` (citing OTP issue #7650):
  tested as part of the profile; did NOT surface the 11:24 train. Not our fix.

## What ALL THREE sources actually agree on (the real, non-contradicted levers)

1. **Move "taste" out of OTP and into curation.** We triple-penalize transfers (OTP
   `boardCost 500` + `transferPenalty 300` + post-engine `[350,550,800,900]`). No
   production OTP (HSL/Entur/Skånetrafiken) uses a nonzero `transferPenalty`. This is a
   real architectural smell — but per the test above, changing it alone did nothing and
   the full profile regressed. So this is a *refactor*, not a quick win: neutralise OTP
   transfer aversion AND simultaneously make curation own all the taste, tested together.
2. **Family-aware dominance, not a global 20-min arrival gate** (oai55 §curation,
   k26 §2.2). Compare cards for dominance only WITHIN a family
   `(origin_board_cluster, trunk_signature, dest_alight_cluster)`, with a small-ε skyline
   (≥12 min earlier + no more transfers + ≤4 extra walk min) and never drop the sole
   representative of a distinct boarding family. This is what keeps `90→347` and sparse-OD
   variety alive without re-introducing junk. **This is the highest-value curation change.**
3. **Unified egress-merge for ALL cards, not just bundle cards** (both reports). Today we
   merge parallel destination lines only on `is_bundle` cards; `347→24` and `347→608`
   (same board + same transfer) stay as 2 thin cards. Merge any cards sharing
   (board stop/cluster, transfer stop, dest corridor) into one richer card
   `347→24/.../608`, guarded by a 250m / same-parent_station boarding constraint so
   genuinely different-stop lines (`289` vs `24`) stay separate.
4. **Conditional far-future cutoff** (k26 §2.2): cut at 60 min only when ≥6 families
   survive; widen to 90/120 min for sparse or rail-led ODs. Avoids sparse-OD starvation.
5. **Humanized ranking: add a one-seat / trunk-comfort bonus** (both reports). Our weights
   are directionally right (INITIAL_WAIT 1.0 > TRANSFER_WAIT 0.7, rail MODE_FACTOR 0.85);
   the missing piece is an explicit simplicity/reliability bonus so a later one-ride train
   (a few min of platform wait) beats a denser bus chain arriving ≤8 min earlier. OTP2
   removed `waitAtBeginningFactor` and warns against `waitReluctance < 1`, so this belongs
   in our post-engine ranker, exactly where we have it.
6. **The highest-ceiling fix is feed synthesis** (all three): synthesize `block_id` and/or
   in-seat `transfers.txt` by detecting same-vehicle continuations (trip A last stop ==
   trip B first stop, contiguous times, within ~350 m), inject before the OTP build →
   default `blockBasedInterlining` then makes `90→347`-style through-services zero-transfer
   and lets the engine generate the connections we're missing. Add `block_id` to
   `schema.sql`/`import.sql` to detect continuations in Postgres.

## Recommended order of work (lowest risk / highest value first)
1. **Unified egress-merge for all cards** + **family-aware dominance** (post-engine,
   in-memory, no latency cost, directly closes the T2r-style thinness). Test against the
   3-app corpus + reference ODs.
2. **Conditional far-future cutoff** (post-engine, sparse-OD coverage).
3. **One-seat/trunk-comfort ranking bonus** (post-engine).
4. **Feed synthesis of block_id / in-seat transfers.txt** (data pipeline; the real ceiling
   for interlines + missing connections). Biggest effort, biggest upside.
5. **NOT the wholesale OTP "coverage profile"** — tested, regresses reference ODs, doesn't
   move visible cards. If pursued, only as a careful refactor that moves ALL taste to
   curation and re-baselines every reference OD.

## Things proven NOT to be the problem (don't retry)
- `groupSimilarity` (capped at 0.99, already max-loose).
- `transferPenalty 300→0` alone (no effect).
- `transitGeneralizedCostLimit` loosening alone (raw pool unchanged).
- `numItineraries` (post-search crop, not a widener).
- `searchWindow` width (raw pool already spans ~2h).
