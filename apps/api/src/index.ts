import { Hono } from "hono";
import { logger } from "hono/logger";
import healthRoutes from "./routes/health";
import stopsRoutes from "./routes/stops";
import planRoutes from "./routes/plan";
import planOtpRoutes from "./routes/plan-otp";
import geocodeRoutes from "./routes/geocode";
import linesRoutes from "./routes/lines";
import { startSiriPoller } from "./siri";

const app = new Hono();

app.use("*", logger());

// ── Public-edge allowlist ───────────────────────────────────────────────
// Requests arriving over the public Cloudflare Tunnel are restricted to a
// safe set of read-only transit endpoints. Anything else (e.g. future
// auth / user / Convex routes) returns 403 until it's explicitly added —
// so adding a new route never accidentally exposes it to the internet.
//
// Tailnet / direct (dev, mobile-over-Tailscale) traffic is UNRESTRICTED:
// it never carries Cloudflare's headers, so the guard is skipped.
//
// To change what's public, edit PUBLIC_ALLOWLIST below (path prefixes).
// Documented in infra/cloudflared/README.md.
const PUBLIC_ALLOWLIST = (
  process.env.PUBLIC_ROUTE_ALLOWLIST ?? "/health,/stops,/plan,/geocode,/lines"
)
  .split(",")
  .map((p) => p.trim())
  .filter(Boolean);

app.use("*", async (c, next) => {
  // cloudflared sets these headers on tunneled requests; their presence
  // means the request came from the public internet via Cloudflare.
  const viaPublicTunnel =
    c.req.header("cf-connecting-ip") != null ||
    c.req.header("cf-ray") != null;
  if (viaPublicTunnel) {
    const path = c.req.path;
    const allowed = PUBLIC_ALLOWLIST.some(
      (prefix) => path === prefix || path.startsWith(prefix + "/"),
    );
    if (!allowed) {
      return c.json({ error: "not_available" }, 403);
    }
  }
  return next();
});

app.route("/health", healthRoutes);
app.route("/stops", stopsRoutes);
// OTP2 is THE router. POST /plan is OTP2; MOTIS is demoted to /plan/motis
// (kept for comparison, no longer the default). The more-specific /plan/motis
// is registered before /plan so it can't be shadowed by the prefix.
app.route("/plan/motis", planRoutes);
app.route("/plan", planOtpRoutes);
app.route("/geocode", geocodeRoutes);
app.route("/lines", linesRoutes);

const port = Number(process.env.PORT ?? 3000);

// Keep the SIRI vehicle snapshot warm (and archive it) in the background where
// SIRI is reachable. No-op in on-demand mode (local dev / poller disabled).
startSiriPoller();

console.log(`API listening on http://localhost:${port}`);

export default {
  port,
  // Headroom over the in-handler SIRI fetch timeouts (max 8s) so a legitimate
  // first-fetch of the multi-MB SIRI snapshot isn't cut off at Bun's 10s default.
  idleTimeout: 30,
  fetch: app.fetch,
};
