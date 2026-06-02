-- Nightly maintenance for the vehicle-position archive.
-- 1) ensure the next few days' partitions exist (so ingest never hits a gap),
-- 2) drop raw partitions older than the retention window.
-- The segment-speed rollup (seg_tt) will be added as a later stage and must
-- run BEFORE the drop; until then this only bounds disk.
--
-- RAW_RETENTION_DAYS: keep this many days of raw positions. ~1.5 GB/day, so 30
-- days ≈ ~45 GB. Set to 30 after expanding the boot volume to 200 GB (the OCI
-- Always Free cap), which left ~157 GB free. 30 days gives the segment-speed
-- model a full month of history (weekday/weekend/holiday day-types) with ample
-- disk headroom. Tune up further if a longer recompute window is ever wanted.

SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 1);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 2);

-- Retention. Bump the argument to keep more history once seg_tt rollup exists.
SELECT veh_obs_drop_old(30);
