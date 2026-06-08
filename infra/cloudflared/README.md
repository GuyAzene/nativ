# Public API access via Cloudflare Tunnel

Exposes the Nativ API at **https://api.nativ-app.com** to the public internet
**without opening any inbound port** on the host or in the OCI security list.
`cloudflared` dials OUT to Cloudflare; Cloudflare fronts TLS, DDoS protection,
and rate-limiting, then forwards requests through the tunnel to the API over
the internal `nativ-network` (`http://nativ-api:3000`).

The OCI security list stays locked to Tailscale only (`UDP 41641`). Tailscale
dev access (`http://$DEPLOY_HOST:3000`) is unaffected and unchanged.

```
public internet → Cloudflare edge (TLS, WAF, rate-limit)
                → tunnel (outbound from box)
                → cloudflared container
                → http://nativ-api:3000  (internal nativ-network)
```

## What's exposed publicly

Only read-only transit endpoints. The API enforces this itself: requests that
arrive with Cloudflare headers (`cf-connecting-ip` / `cf-ray`) are limited to
an allowlist; anything else returns `403`. Tailnet/direct traffic is
unrestricted (no CF headers). See `apps/api/src/index.ts`.

Default public allowlist (path prefixes): `/health`, `/stops`, `/plan`,
`/geocode`. All are read-only GET endpoints (geocode/plan also accept the
query params the app sends); none mutate data.

**To change what's public:** set `PUBLIC_ROUTE_ALLOWLIST` (comma-separated
prefixes) on the API container, or edit the `PUBLIC_ALLOWLIST` default in
`apps/api/src/index.ts`. Adding a new API route does NOT expose it publicly
until you add its prefix here — so user/auth/Convex routes stay private until
Better Auth is wired.

## One-time setup

1. **Create the tunnel** (Cloudflare dashboard, since azene.co is already on
   Cloudflare):
   - Zero Trust → Networks → Tunnels → **Create a tunnel** → Cloudflared →
     name it `nativ`.
   - On the install screen, copy the token (the long string after `--token`).
   - Add a **Public Hostname**:
     - Subdomain `nativ`, Domain `azene.co`
     - Service: **HTTP**, URL `nativ-api:3000`
   - (Cloudflare auto-creates the `api.nativ-app.com` DNS record.)

2. **Provide the token** on the box: create `infra/cloudflared/.env` with
   `TUNNEL_TOKEN=<value>` (gitignored), or add it to Infisical as
   `TUNNEL_TOKEN` and route through `secrets-run.sh`.

3. **Start it:** `make cloudflared-up` (or
   `docker compose -f infra/cloudflared/docker-compose.yml up -d`).

4. **Verify** from OFF the tailnet (e.g. phone on cellular):
   `curl https://api.nativ-app.com/health` → 200. A non-allowlisted path
   (e.g. `/geocode`) → 403.

## To change the public hostname → service mapping

It lives in the Cloudflare dashboard (tunnel → Public Hostname), not in this
repo. Edit it there; no redeploy needed.

## Rate limiting / WAF

Configure in the Cloudflare dashboard (Security → WAF / Rate limiting rules)
for `api.nativ-app.com`. Recommended: a basic rate limit per IP on `/plan` and
`/stops` to deter scraping/DoS.

## Tear down (revert to Tailscale-only)

`make cloudflared-down` (or `docker compose ... down`). With cloudflared
stopped, `api.nativ-app.com` returns a Cloudflare error and the box is reachable
only via Tailscale again. Nothing else to undo — no ports were ever opened.
