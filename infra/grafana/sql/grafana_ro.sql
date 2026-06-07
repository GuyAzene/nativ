-- Read-only Grafana role on the app DB. Grafana can SELECT only — never write.
-- Apply once (and re-runnable safely):
--   docker exec -i nativ-pg psql -U nativ -d nativ < infra/grafana/sql/grafana_ro.sql
-- Then set its password to match NATIV_PG_RO_PASSWORD in infra/grafana/.env:
--   docker exec -i nativ-pg psql -U nativ -d nativ -c "ALTER ROLE grafana_ro PASSWORD '<that value>';"

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    CREATE ROLE grafana_ro LOGIN PASSWORD 'CHANGE_ME_TO_MATCH_ENV';
  END IF;
END $$;

GRANT CONNECT ON DATABASE nativ TO grafana_ro;
GRANT USAGE ON SCHEMA public TO grafana_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO grafana_ro;
-- Future tables (each refresh recreates some) stay readable automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO grafana_ro;
