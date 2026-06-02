-- Nightly maintenance for the vehicle-position archive.
-- 1) ensure the next few days' partitions exist (so ingest never hits a gap),
-- 2) drop raw partitions older than the retention window.
-- The segment-speed rollup (seg_tt) will be added as a later stage and must
-- run BEFORE the drop; until then this only bounds disk.
--
-- RAW_RETENTION_DAYS: keep this many days of raw positions. ~1.5 GB/day, so 7
-- days ≈ ~10 GB. Tune up if disk allows and you want a longer recompute window.

SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 1);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 2);

-- Retention. Bump the argument to keep more history once seg_tt rollup exists.
SELECT veh_obs_drop_old(7);
