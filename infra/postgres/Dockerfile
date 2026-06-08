FROM postgres:16-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        postgresql-16-postgis-3 \
        postgresql-16-postgis-3-scripts \
    && rm -rf /var/lib/apt/lists/*

# Bake the one-time init (PostGIS extensions, 01-postgis.sql) into the image so a FRESH
# data volume self-initializes identically in local dev and on Dokploy — no init bind-mount
# needed anywhere. Runs only when the data dir is empty (postgres entrypoint behaviour), so
# it's a no-op on the existing populated volumes.
COPY init/ /docker-entrypoint-initdb.d/
