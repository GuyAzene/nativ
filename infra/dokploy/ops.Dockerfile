# Ops toolbox for the Nativ nightly maintenance.
#
# Run as an EPHEMERAL sibling container by a Dokploy "Dokploy Server" scheduled
# task (that task type executes inside the Dokploy container, which holds the
# docker socket). The launcher is one line:
#
#   docker run --rm \
#     -v /var/run/docker.sock:/var/run/docker.sock \
#     -v /home/guy/nativ:/repo -v /home/guy/nativ-backups:/backups \
#     -e BACKUP_DIR=/backups -w /repo nativ-ops:latest \
#     bash infra/dokploy/nightly.sh
#
# Because the docker socket is the HOST daemon, every `docker exec nativ-pg ...`,
# `docker run ...` (incl. the ~12 GB OTP graph build, a sibling that gets host
# RAM directly), and `docker compose ...` from inside here reaches the real host
# containers + named volumes. The repo is bind-mounted (host path resolved by the
# daemon), so the scripts run unchanged. No long-lived footprint, no SSH.
FROM docker:27-cli

RUN apk add --no-cache \
      bash curl python3 make unzip tar gzip coreutils tzdata \
      docker-cli-compose

WORKDIR /repo
ENV TZ=Asia/Jerusalem
CMD ["bash"]
