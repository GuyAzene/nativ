# api: Nativ's API on guy-cloud

Today it does one thing: it passes requests for live arrivals at a stop on to
MoT's SIRI service (SIRI-SM, [ICD version 2.8][icd]). MoT answers only from
guy-cloud's address, which MoT allowlisted, and only with Nativ's key. So this
runs on guy-cloud, keeps the key there, and lets Nativ's other pieces ask
through it.

    GET https://api.nativ-app.com/health
        "ok", with no token.
    GET https://api.nativ-app.com/siri/stop-monitoring?MonitoringRef=32902
        MoT's JSON answer, as MoT sends it.
        Needs "Authorization: Bearer <NATIV_API_TOKEN>".

The parameters are the ICD's (section 7.10), passed on as they are:
`MonitoringRef` (a stop code, up to 20 with commas, or `all`,
`AllActiveTripsFilter`, `AllPlannedTripsFilter`), `LineRef`, `PreviewInterval`
(`PT45M`), `StartTime` (`20261212T090000P02`), `MaximumStopVisits`,
`MaximumStopVisitsPerLine`, `StopVisitDetailLevel` (`normal` or `calls`),
`MaximumNumberOfCallsOnwards`. A snapshot (`AllActiveTripsFilter`,
`AllPlannedTripsFilter`) takes only `StopVisitDetailLevel`, and needs it:
without it MoT answers with an empty body.

[icd]: https://www.gov.il/BlobFolder/generalpage/real_time_information_siri/he/ICD_SM_28_32.pdf

## Files

| File | What | Why |
|---|---|---|
| `src/server.ts` | The two routes, the token check, 60 requests a minute per client. | Only Nativ may use MoT's key, and no client may use it up. |
| `src/siri.ts` | Checks a request against the ICD, asks MoT, keeps each answer 10 seconds (a snapshot 15 to 60). | A bad request never reaches MoT; riders at the same stop share one request; snapshots follow MoT's 15-second rule (ICD 7.18.2). |
| `src/server.test.ts` | The API against a stand-in for MoT (`bun test`). | Proves the token, the ICD's rules, the cache, and that the key never comes back. |
| `certs/` | The public GeoTrust certificate MoT's server leaves out. | Without it the API can't check MoT's HTTPS certificate. |
| `Dockerfile` | The image. | |
| `compose.yml` | The API and the Cloudflare tunnel, as Dokploy deploys them. | The tunnel serves `api.nativ-app.com` over HTTPS without a public port on guy-cloud. |

## How it is protected

- **A token.** Every request except `/health` needs `NATIV_API_TOKEN`, compared
  in constant time. Without it the answer is 401, and MoT is not asked.
- **No public port.** The API is on a network only the tunnel shares. The only
  way in from the internet is `api.nativ-app.com`, through Cloudflare.
- **HTTPS only.** Cloudflare also answers plain http; the API refuses those
  requests with 403, so a token is never accepted after crossing unencrypted.
- **Only what the ICD allows.** Unknown parameters, bad values and requests
  the ICD forbids are refused with 400 before MoT is asked.
- **The key stays inside.** MoT's address and key are only in the environment.
  They are never in an answer or a log line. MoT's error pages are not passed
  on (502 with a short reason), and a key in an answer would be blanked.
- **Limits.** 60 requests a minute per client (Cloudflare's client address),
  a 10-second cache per request, timeouts of 8 seconds (30 for a snapshot).
- **Fails closed.** Without its secrets, or with a token shorter than 32
  characters, it does not start.

## Secrets

All in Infisical (environment `prod`), given to the service by Dokploy, never
written in this repo:

| Name | What |
|---|---|
| `MOT_SIRI_BASE_URL` | MoT's base address, from MoT's email (ICD 7.4). |
| `MOT_SIRI_KEY` | Nativ's key, from MoT. |
| `NATIV_API_TOKEN` | The token a client sends, 32 characters or more (`openssl rand -hex 32`). |
| `CLOUDFLARE_TUNNEL_TOKEN` | The tunnel's token, from Cloudflare (Zero Trust, Networks, Tunnels). |

## Deploy

Dokploy on guy-cloud (https://dokploy.skate-bonito.ts.net, over Tailscale):
project `nativ`, compose service `api`, from GitHub `GuyAzene/nativ`, branch
`GuyAzene/nativ-rebuild`, compose path `./api/compose.yml`. A push does not
deploy: GitHub cannot reach Dokploy, which is only on Tailscale. After a push,
press Deploy on the service in Dokploy.

Dokploy reads Infisical through its Secrets Providers (Settings, provider
`infisical-nativ-prod`). The service's Environment tab holds only references,
one per secret, like `MOT_SIRI_KEY=${{vault.infisical-nativ-prod.MOT_SIRI_KEY}}`;
Dokploy fills them in on each deploy.

In Cloudflare the tunnel's public hostname is `api.nativ-app.com` to
`http://api:3000`.

## Run it here

    cd api && bun test
    MOT_SIRI_BASE_URL=... MOT_SIRI_KEY=... NATIV_API_TOKEN=... bun src/server.ts

MoT refuses any address but guy-cloud's, so here it answers only with 502.
