# Kestra, extended so its flows can drive the Nativ stack ON THE HOST.
#
# The stock kestra image is a JVM-only image: it can mount the Docker socket but
# has no `docker` CLI, no compose plugin, no `make`, no `psql`. Our flows run the
# EXISTING ops commands (`make db-refresh`, `make otp2-refresh`, `make api-deploy`,
# `docker exec nativ-pg psql ...`, `pg_dump`) against the repo bind-mounted at
# /home/guy/nativ, using the Process task runner (runs in this container, which
# has the socket). So this image adds those CLIs. Pin the base when stable.
FROM kestra/kestra:latest

USER root

# Distro-dynamic: the kestra base is currently Ubuntu (jammy), but derive the
# Docker apt repo from /etc/os-release ($ID + $VERSION_CODENAME) so a future base
# switch (e.g. Ubuntu->Debian) doesn't silently break the build.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg make postgresql-client gzip unzip; \
    install -m 0755 -d /etc/apt/keyrings; \
    . /etc/os-release; \
    curl -fsSL "https://download.docker.com/linux/${ID}/gpg" \
      | gpg --dearmor -o /etc/apt/keyrings/docker.gpg; \
    chmod a+r /etc/apt/keyrings/docker.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin; \
    rm -rf /var/lib/apt/lists/*
