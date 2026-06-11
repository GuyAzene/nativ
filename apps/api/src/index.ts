import { Hono } from "hono";
import { logger } from "hono/logger";
import { Scalar } from "@scalar/hono-api-reference";
import healthRoutes from "./routes/health";
import stopsRoutes from "./routes/stops";
import planOtpRoutes from "./routes/plan-otp";
import linesRoutes from "./routes/lines";
import { openapiDoc } from "./openapi";
import { startSiriPoller, stopCacheSize } from "./siri";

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
  process.env.PUBLIC_ROUTE_ALLOWLIST ?? "/health,/stops,/plan,/lines"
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

// Interactive API explorer (admin; tailnet/direct only — not in the public
// allowlist, so 403 over the Cloudflare tunnel). /openapi serves the generated
// spec; /docs renders Scalar against it.
app.get("/openapi", (c) => c.json(openapiDoc));
app.get("/docs", Scalar({ url: "/openapi" }));

// Memory-debug endpoints — mounted ONLY when DEBUG_HEAP=1, and NOT in PUBLIC_ALLOWLIST, so the
// guard above 403s them over the public tunnel (tailnet/direct only). Off by default; flip the env
// while hunting a memory creep, then restart. /debug/heap is cheap; /debug/heap-snapshot dumps the
// full JSC heap (large) for offline analysis.
if (process.env.DEBUG_HEAP === "1") {
  app.get("/debug/heap", (c) =>
    c.json({ mem: process.memoryUsage(), stopCache: stopCacheSize() }),
  );
  app.get("/debug/heap-snapshot", (c) => c.json(Bun.generateHeapSnapshot()));
  console.log("[debug] /debug/heap + /debug/heap-snapshot mounted (DEBUG_HEAP=1)");
}

app.route("/health", healthRoutes);
app.route("/stops", stopsRoutes);
// OTP2 is THE router: POST /plan. (The old /plan/motis + /geocode endpoints were
// removed; the app geocodes via Apple MapKit on-device.)
app.route("/plan", planOtpRoutes);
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
