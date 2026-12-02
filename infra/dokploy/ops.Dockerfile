# The image the nightly runs in: Docker CLI and the tools the ops scripts
# need. A Dokploy scheduled task starts it as a short-lived container with the
# host's Docker socket and the repo mounted (the command is in
# docs/OPERATIONS.md), so the scripts drive the real host containers.
FROM docker:27-cli

RUN apk add --no-cache \
      bash curl python3 make unzip tar gzip coreutils tzdata \
      docker-cli-compose

WORKDIR /repo
ENV TZ=Asia/Jerusalem
CMD ["bash"]
