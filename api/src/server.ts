// Nativ's API on guy-cloud. Today it does one thing: it passes stop
// monitoring requests on to MoT's SIRI service, which answers only from
// guy-cloud's address and only with Nativ's key (siri.ts).
//
//   GET /health                          "ok", with no token
//   GET /siri/stop-monitoring?<ICD 2.8 parameters>
//        MoT's JSON answer. Needs "Authorization: Bearer <NATIV_API_TOKEN>".
//
// Anything else is 404. It is reached from the internet only through the
// Cloudflare tunnel (README.md), and listens on no public port.

import { timingSafeEqual } from "node:crypto";
import { BadRequest, checkRequest, siriConfigured, stopMonitoring, Upstream } from "./siri";

const TOKEN = process.env.NATIV_API_TOKEN ?? "";
const PORT = Number(process.env.PORT ?? 3000);

// Each client may make 60 requests a minute (a board refreshing every 10
// seconds makes 6). Clients are told apart by the address Cloudflare saw.
const PER_MINUTE = 60;
const used = new Map<string, { minute: number; n: number }>();

function tooMany(client: string): boolean {
  const minute = Math.floor(Date.now() / 60_000);
  const u = used.get(client);
  if (!u || u.minute !== minute) {
    used.set(client, { minute, n: 1 });
    if (used.size > 10_000) for (const [k, v] of used) if (v.minute !== minute) used.delete(k);
    return false;
  }
  return ++u.n > PER_MINUTE;
}

// Compares in constant time, so the token can't be guessed from how long a
// wrong one takes to refuse.
function tokenOk(header: string | null): boolean {
  const given = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(TOKEN);
  return given.length === want.length && timingSafeEqual(given, want);
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export async function handle(req: Request, client: string): Promise<Response> {
  const url = new URL(req.url);
  if (req.method !== "GET") return json(405, { error: "only GET" });
  // Cloudflare says how the client came in. Over plain http the token crossed
  // the internet unencrypted, so the API refuses, and a client sent to http by
  // mistake fails at once instead of working.
  if (req.headers.get("x-forwarded-proto") === "http") return json(403, { error: "use https" });
  if (url.pathname === "/health") return new Response("ok");
  if (url.pathname !== "/siri/stop-monitoring") return json(404, { error: "not found" });
  if (!tokenOk(req.headers.get("authorization"))) return json(401, { error: "a valid token is needed" });
  if (tooMany(client)) return json(429, { error: "too many requests" }, { "retry-after": "60" });
  try {
    const { body, age } = await stopMonitoring(checkRequest(url.searchParams));
    return new Response(body, { headers: { "content-type": "application/json; charset=utf-8", age: String(age) } });
  } catch (e) {
    if (e instanceof BadRequest) return json(400, { error: e.message });
    if (e instanceof Upstream) return json(502, { error: e.message });
    console.error("unexpected:", e instanceof Error ? e.name : "error");
    return json(500, { error: "internal error" });
  }
}

if (import.meta.main) {
  // Fail closed: without its secrets the service does not start.
  if (TOKEN.length < 32) throw new Error("NATIV_API_TOKEN is missing or shorter than 32 characters");
  if (!siriConfigured()) throw new Error("MOT_SIRI_BASE_URL or MOT_SIRI_KEY is missing");
  Bun.serve({
    port: PORT,
    async fetch(req, server) {
      const started = performance.now();
      const client = req.headers.get("cf-connecting-ip") ?? server.requestIP(req)?.address ?? "?";
      const res = await handle(req, client);
      const path = new URL(req.url).pathname;
      console.log(`${req.method} ${path} ${res.status} ${(performance.now() - started).toFixed(0)}ms`);
      return res;
    },
  });
  console.log(`listening on ${PORT}`);
}
