# Nativ's API: Bun on Alpine, the source, and the one public CA certificate
# MoT's SIRI server leaves out of its chain. No dependencies to install.
FROM oven/bun:1.4.5-alpine
# Times in the logs in Israel time.
RUN apk add --no-cache tzdata
ENV TZ=Asia/Jerusalem
WORKDIR /app
COPY src ./src
# MoT's server sends its certificate without the intermediate one (GeoTrust
# TLS RSA CA G1, public), so fetch could not check it without this.
COPY certs ./certs
ENV NODE_EXTRA_CA_CERTS=/app/certs/GeoTrustTLSRSACAG1.pem
USER bun
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["bun", "src/server.ts"]
