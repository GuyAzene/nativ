# Build context is infra/siri/ (so the vendored CA cert in ../certs is
# available). See infra/siri/docker-compose.yml.
FROM oven/bun:1.2-alpine

WORKDIR /app
COPY bridge/package.json ./
RUN bun install
COPY bridge/src ./src
COPY certs ./certs

# The MoT endpoint serves an incomplete TLS chain; supply the vendored
# intermediate so Bun's fetch can verify it.
ENV NODE_EXTRA_CA_CERTS=/app/certs/GeoTrustTLSRSACAG1.pem
ENV PORT=8090
EXPOSE 8090

CMD ["bun", "run", "src/index.ts"]
