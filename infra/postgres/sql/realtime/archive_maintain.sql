-- Nightly upkeep of the realtime archive (run after archive.sql and
-- seg_runtime.sql have created the tables and functions).
--
-- 1. make sure today's and the next two days' veh_obs partitions exist, so the
--    API's position archiver never writes into a missing partition
-- 2. roll yesterday's raw positions up into per-segment travel times. Yesterday
--    is the latest complete service day (the nightly runs ~23:30), so each day
--    is extracted exactly once
-- 3. rebuild the seg_runtime percentiles over the last 30 days of segment times
-- 4. drop raw position partitions older than RAW_RETENTION_DAYS
--
-- RAW_RETENTION_DAYS = 30: raw positions are ~1.5 GB/day, so 30 days is about
-- 45 GB of disk. Lower it on a small disk; the rolled-up seg_obs rows are tiny
-- and are kept regardless.

SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 1);
SELECT veh_obs_ensure_partition((now() AT TIME ZONE 'Asia/Jerusalem')::date + 2);

SELECT eta_extract_seg_obs((now() AT TIME ZONE 'Asia/Jerusalem')::date - 1);
SELECT eta_rebuild_seg_runtime(30);

SELECT veh_obs_drop_old(30);  -- RAW_RETENTION_DAYS
