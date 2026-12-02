-- gtfs_load: load one GTFS text file into a table, matching columns BY NAME.
--
--   SELECT gtfs_load('stops', '/tmp/gtfs/national/stops.txt');
--   SELECT gtfs_load('trips', '/tmp/gtfs/national/trips.txt', no_quotes => true);
--
-- Why by name: Postgres COPY maps columns by position. Feeds reorder and add
-- columns (the Tel Aviv feed did both in 2026), and a positional COPY then
-- either fails or, worse, loads values into the wrong columns. This function
-- reads the file's header line, loads the file as text, and copies over only
-- the columns the table has, casting each one to the table's type.
--
-- Schema drift is reported, never silent:
--   - a column the feed ships that the table lacks -> WARNING (ignored)
--   - a column the table has that the feed lacks   -> WARNING (left NULL)
-- The load scripts turn every WARNING into a line in their final summary.
--
-- GTFS dates (YYYYMMDD) are converted for `date` columns. Times stay text
-- because GTFS allows 25:30:00 on the late service day.
--
-- no_quotes: the MoT trips.txt has bare " characters inside headsigns
-- (e.g. אוניברסיטת ת"א) without CSV quoting. Normal CSV parsing treats that as
-- an opening quote and swallows the following rows. no_quotes sets the quote
-- character to a byte that never occurs, so " is plain text.
--
-- Needs superuser (pg_read_file + server-side COPY), which the nativ role is.
-- Returns the number of rows loaded.

CREATE OR REPLACE FUNCTION gtfs_load(
  target    regclass,
  path      text,
  no_quotes boolean DEFAULT false
) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  header      text;
  head_bytes  bytea;
  file_cols   text[];
  table_cols  text[];
  quote_opt   text := CASE WHEN no_quotes THEN ', QUOTE E''\b''' ELSE '' END;
  insert_cols text;
  select_exprs text;
  n           bigint;
  col         text;
BEGIN
  -- Header = first line, without a UTF-8 BOM, a trailing CR, quotes or spaces.
  -- Read bytes and cut at the first newline before decoding: a fixed-size text
  -- read can end in the middle of a Hebrew character and fail to decode.
  head_bytes := pg_read_binary_file(path, 0, 8192);
  header := convert_from(substring(head_bytes FROM 1 FOR position('\x0a'::bytea IN head_bytes) - 1), 'UTF8');
  header := replace(replace(header, E'﻿', ''), E'\r', '');
  SELECT array_agg(btrim(c, ' "') ORDER BY i)
    INTO file_cols
    FROM unnest(string_to_array(header, ',')) WITH ORDINALITY AS t(c, i);

  SELECT array_agg(a.attname::text ORDER BY a.attnum)
    INTO table_cols
    FROM pg_attribute a
   WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped;

  FOREACH col IN ARRAY file_cols LOOP
    IF NOT col = ANY (table_cols) THEN
      RAISE WARNING '% ships column "%" that the % table does not have (ignored)', path, col, target;
    END IF;
  END LOOP;
  FOREACH col IN ARRAY table_cols LOOP
    IF NOT col = ANY (file_cols) THEN
      RAISE WARNING '% has no column "%" that the % table expects (left NULL)', path, col, target;
    END IF;
  END LOOP;

  -- Fast path: the file has exactly the table's columns in the table's order
  -- and nothing needs converting. COPY straight in (this is the
  -- stop_times case, the biggest file, where a second pass would double the load time).
  IF file_cols = table_cols AND NOT EXISTS (
       SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped
          AND a.atttypid = 'date'::regtype) THEN
    EXECUTE format('COPY %s FROM %L WITH (FORMAT csv, HEADER true%s)', target, path, quote_opt);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END IF;

  -- General path: load every column as text, then cast what the table keeps.
  DROP TABLE IF EXISTS pg_temp._gtfs_raw;
  EXECUTE format('CREATE TEMP TABLE _gtfs_raw (%s)',
    (SELECT string_agg(format('%I text', c), ', ') FROM unnest(file_cols) AS c));
  EXECUTE format('COPY _gtfs_raw FROM %L WITH (FORMAT csv, HEADER true%s)', path, quote_opt);

  SELECT string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum),
         string_agg(
           CASE WHEN a.atttypid = 'date'::regtype
                THEN format('to_date(NULLIF(%I, %L), %L)', a.attname, '', 'YYYYMMDD')
                ELSE format('NULLIF(%I, %L)::%s', a.attname, '', format_type(a.atttypid, a.atttypmod))
           END, ', ' ORDER BY a.attnum)
    INTO insert_cols, select_exprs
    FROM pg_attribute a
   WHERE a.attrelid = target AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname::text = ANY (file_cols);

  EXECUTE format('INSERT INTO %s (%s) SELECT %s FROM _gtfs_raw', target, insert_cols, select_exprs);
  GET DIAGNOSTICS n = ROW_COUNT;
  DROP TABLE _gtfs_raw;
  RETURN n;
END;
$$;
