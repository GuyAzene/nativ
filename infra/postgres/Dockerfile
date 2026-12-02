FROM postgres:16-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        postgresql-16-postgis-3 \
        postgresql-16-postgis-3-scripts \
    && rm -rf /var/lib/apt/lists/*

# The one-time init (init/01-extensions.sql: PostGIS) is part of the image, so
# a fresh data volume sets itself up the same way locally and on Dokploy. The
# postgres entrypoint runs it only when the data directory is empty.
COPY init/ /docker-entrypoint-initdb.d/
