FROM oven/bun:1.2-alpine

# tzdata so TZ=Asia/Jerusalem resolves (Alpine ships no zoneinfo by default;
# without this, container logs/timestamps stay UTC regardless of TZ).
RUN apk add --no-cache tzdata

WORKDIR /app

COPY package.json ./
RUN bun install --production

COPY src ./src
COPY tsconfig.json ./
COPY certs ./certs

# The MoT SIRI endpoint serves an incomplete TLS chain; supply the vendored
# intermediate (a public DigiCert/GeoTrust CA, not a secret) so Bun's fetch
# can verify it when the API calls SIRI directly. Same cert the bridge uses.
ENV NODE_EXTRA_CA_CERTS=/app/certs/GeoTrustTLSRSACAG1.pem

EXPOSE 3000

CMD ["bun", "run", "src/index.ts"]
