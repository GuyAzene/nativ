# Walk-vs-service ranking — research + plan

> Status: research done (2026-06-05), implementation pending. Grounds the fix
> for "a far-but-frequent boarding outranks a near single-good-line boarding."

## The problem (concrete failing case)

OD: Jabotinsky → Reichman University, Mon 2026-06-08 10:59.

The planner ranked a **606 m-walk `3/90` bundle ABOVE a 186 m-walk `90`** to the
same destination. Pulled from `/plan`:

| Card | Lines | Access walk | Next departure | **Sustained headway** |
|---|---|---|---|---|
| `3/90 > 347` | 2-line bundle | **606 m** | 11:10 | **1200 s (20 min)** |
| `90 > 347`   | single line   | **186 m** | 11:35 | **540 s (9 min)** |

The close `90` is **structurally more frequent** (9 min vs 20 min). It only lost
because its *next* bus had a one-off 25-min gap, while the bundle happened to
have an earlier trip. Our GC rewarded that **transient gap** instead of the
**sustained frequency**. Moovit, for the identical query, suppresses the far
`3/90` entirely (it shows `66→347`, `24/25/125/126→347`, `90→34/39`).

This is NOT the same as the legitimate case the user raised: "walk 600 m to a
6-line bundle that all reach RUNI" — there the extra walk buys *structural*
frequency + variety, and should be kept. The fix must tell the two apart.

## What the literature says (cited)

1. **Walk-for-frequency is a real, BOUNDED soft tradeoff — not a hard cutoff.**
   Stated-choice across 6 Australian cities (Rose, Mulley, Tsai, Hensher 2013,
   ATRF; Transport Policy 2018): riders walk **206–327 m further for a 10-min
   headway reduction** (206 Brisbane, 234 Sydney, 251 Canberra, 260 Adelaide,
   289 Perth, 327 Melbourne), significant in all six (t = 3.80–7.21). →
   **exchange rate ≈ 20–33 m of extra walk per minute of headway saved**
   (mid ≈ **25 m/min**). A hard "400 m rule" is wrong (breaks remote riders);
   a soft per-search exchange rate is the established model.
   <https://australasiantransportresearchforum.org.au/wp-content/uploads/2022/03/2013_rose_mulley_tsai_hensher.pdf>

2. **Access-walk willingness is service-quality-dependent**, not a fixed budget.
   ~half of bus riders willing to walk further if frequency improves (Tasmania,
   J. Transport & Health 2021, n≈1,402).
   <https://www.sciencedirect.com/science/article/abs/pii/S2214140521001699>

3. **Empirical GC relativities (Wardman 2016 European meta-analysis):** walk
   **≈1.45×** IVT, access ≈1.59×, wait ≈1.50×, interchange wait ≈1.50×, but
   **headway/frequency only ≈0.63× IVT**. So frequency improvements are weighted
   *well below* in-vehicle time — a one-off earlier departure should not dominate
   a modest walk penalty. (Our current `WALK = 1.75` sits just above the
   ~1.45–1.59 empirical urban band.)
   <https://eprints.whiterose.ac.uk/id/eprint/104595/1/European%20meta%20paper%20final%20accepted%20for%20publication.pdf>

## The fix (principled)

The discriminator is **STRUCTURAL frequency (sustained combined-frequency wait,
Spiess-Florian over the service window) vs TRANSIENT advantage (a one-off
schedule gap right now)**.

Soft per-search rule (dominance.ts style): when a far boarding and a near
boarding reach the **same destination**, prefer the near one **unless the far
one's SUSTAINED combined-frequency wait beats it by enough to clear the
~25 m/min walk exchange rate**:

```
extra_walk_m  ≤  ~25 m/min × sustained_headway_improvement_min   → far is worth it
```

- Failing case: ~420 m extra walk needs ~13–21 min of *sustained* headway gain.
  `3/90` (20 min) vs `90` (9 min) gives a *negative* sustained gain → suppress.
- RUNI 6-line case: large sustained combined-frequency gain → easily clears → keep.

Key: evaluate on **sustained** combined frequency, NOT the instantaneous
next-departure gap.

### GC parameters (for A/B)
- Keep `IN_VEHICLE = 1.0`.
- `WALK` (access portion): test {1.45, 1.55, 1.75}. Empirical anchor ~1.45–1.59.
- Frequency credit at ~0.63× IVT (well below in-vehicle), not 1:1.
- Optional: mild convex curvature on long access walks (rising marginal penalty,
  no hard cutoff).

### Validation
Confidence: the empirical anchors are high; the specific blend + curvature +
structural-vs-transient discriminator are engineering choices to A/B against the
3 reference ODs, the two failing ODs above, and Moovit-parity (which suppresses
the far `3/90`).
