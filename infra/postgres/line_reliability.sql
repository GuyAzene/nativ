-- Per-line headway reliability (the human-factor CV layer).
--
-- WHY: research6's bundle wait-variance + transfer buffers need a per-line
-- headway coefficient-of-variation (how erratic a line's gaps actually are).
-- E[W] = (H/2)(1+CV^2); a bundle's combined CV = sum((f_i/F)^2 CV_i^2) shrinks
-- with each parallel line, which is exactly why a frequent bundle beats one fast
-- line. We were using a constant CV=0.4; real data (Open Bus Stride archive)
-- shows ~0.6, so this table holds the measured value per line.
--
-- HYBRID SOURCE: `source` distinguishes where a row came from — 'stride'
-- (Hasadna Open Bus historical backfill, bridges us NOW) vs 'veh_obs' (our own
-- SIRI archive, takes over as it accrues history). The consumer
-- (apps/api .../plan-otp.ts) reads CV regardless of source; switching sources
-- never touches routing code.
--
-- Idempotent. Populated by infra/reliability/stride-cv.ts (emits upserts).

CREATE TABLE IF NOT EXISTS line_reliability (
  route_short_name   text NOT NULL,          -- rider-facing line (the "25" a rider waits for)
  dow_bucket         text NOT NULL,          -- 'weekday' | 'friday' | 'saturday'
  headway_cv         double precision,       -- stddev(gaps)/mean(gaps) of observed headways
  median_headway_sec double precision,       -- observed median gap (sanity / diagnostics)
  sample_count       integer NOT NULL DEFAULT 0,  -- # of observed gaps behind the CV
  source             text NOT NULL DEFAULT 'stride',
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (route_short_name, dow_bucket, source)
);
