// The API: routes, the public-access guard, and request logging.
//
//   GET  /health                 is the API up
//   GET  /stops, /stops/:id, /stops/:id/upcoming   (routes/stops.ts)
//   POST /plan                   trip planning (routes/plan.ts, src/plan/)
//   GET  /lines/...              line shapes, stops, live vehicles (routes/lines.ts)
//   GET  /docs, /openapi         API explorer (not public)
//
// Every request is logged as one line when it finishes, with its timing,
// status and whatever the handler recorded on its Trace (see trace.ts).

import { Hono } from "hono";
import { Scalar } from "@scalar/hono-api-reference";
import { config } from "./config";
import { errorMessage, log } from "./log";
import { openapiDoc } from "./openapi";
import { OtpError } from "./otp";
import healthRoutes from "./routes/health";
import linesRoutes from "./routes/lines";
import planRoutes from "./routes/plan";
import stopsRoutes from "./routes/stops";
import { startSiriPoller, stopCacheSize } from "./siri";
import { Trace } from "./trace";

export type Env = { Variables: { trace: Trace } };
const app = new Hono<Env>();

// One log line per request.
app.use("*", async (c, next) => {
  const trace = new Trace(crypto.randomUUID().slice(0, 8));
  c.set("trace", trace);
  c.header("x-request-id", trace.id);
  const t0 = performance.now();
  await next();
  const status = c.res.status;
  const fields = { req: trace.id, method: c.req.method, path: c.req.path, status, ms: Math.round(performance.now() - t0), ...trace.fields };
  if (status >= 500) log.error("request", fields);
  else if (c.req.path === "/health") log.debug("request", fields);
  else log.info("request", fields);
});

// Public access guard. Requests that come through the Cloudflare tunnel
// carry cf-ray / cf-connecting-ip; they may only use the allowlisted paths
// (PUBLIC_ROUTE_ALLOWLIST), so a new route is private until it is added.
// Direct and tailnet requests are not restricted.
app.use("*", async (c, next) => {
  const viaTunnel = c.req.header("cf-connecting-ip") != null || c.req.header("cf-ray") != null;
  if (viaTunnel && !config.publicRoutes.some((p) => c.req.path === p || c.req.path.startsWith(p + "/"))) {
    return c.json({ error: "not_available" }, 403);
  }
  return next();
});

app.route("/health", healthRoutes);
app.route("/stops", stopsRoutes);
app.route("/plan", planRoutes);
app.route("/lines", linesRoutes);
app.get("/openapi", (c) => c.json(openapiDoc));
app.get("/docs", Scalar({ url: "/openapi" }));

// Memory debugging, only with DEBUG_HEAP=1 (never public).
if (config.debugHeap) {
  app.get("/debug/heap", (c) => c.json({ mem: process.memoryUsage(), stopCache: stopCacheSize() }));
  app.get("/debug/heap-snapshot", (c) => c.json(Bun.generateHeapSnapshot()));
}

// Anything a handler throws: log it with its request id, answer 500 (502
// when OTP failed).
app.onError((err, c) => {
  const trace = c.get("trace");
  const upstream = err instanceof OtpError;
  log.error("request_failed", { req: trace?.id, path: c.req.path, error: errorMessage(err), stack: err.stack?.split("\n")[1]?.trim() });
  return c.json({ error: upstream ? "upstream_failed" : "internal_error", request_id: trace?.id }, upstream ? 502 : 500);
});

app.notFound((c) => c.json({ error: "not_found" }, 404));

startSiriPoller();
log.info("listening", { port: config.port, otp: config.otpUrl, pg: `${config.pg.host}:${config.pg.port}`, siri: config.siri.baseUrl ? "on" : "off", debug_heap: config.debugHeap });

export default {
  port: config.port,
  // Above the longest in-handler timeout (OTP 30 s) so Bun doesn't cut a
  // slow request off first.
  idleTimeout: 40,
  fetch: app.fetch,
};
