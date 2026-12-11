// The API against a stand-in for MoT's server: the token, the ICD's rules, the
// cache, and that the key never comes back.   bun test (in api/)
import { afterAll, beforeAll, expect, test } from "bun:test";

const KEY = "test-key-0123456789";
const TOKEN = "t".repeat(40);
const seen: string[] = [];
let reply: (url: URL) => Response = () => Response.json({ Siri: { ServiceDelivery: {} } });

const mot = Bun.serve({ port: 0, fetch: (req) => { const u = new URL(req.url); seen.push(u.pathname + u.search); return reply(u); } });
process.env.MOT_SIRI_BASE_URL = `http://127.0.0.1:${mot.port}/base/`;
process.env.MOT_SIRI_KEY = KEY;
process.env.NATIV_API_TOKEN = TOKEN;
const { handle } = await import("./server");

const get = (path: string, token: string | null = TOKEN, client = "1.1.1.1") =>
  handle(new Request(`http://x${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), client);

beforeAll(() => { seen.length = 0; });
afterAll(() => mot.stop(true));

test("health needs no token and says nothing else", async () => {
  const r = await get("/health", null);
  expect(r.status).toBe(200);
  expect(await r.text()).toBe("ok");
});

test("no token, a wrong token, or a token of the wrong length: 401, and MoT is not asked", async () => {
  for (const t of [null, "x".repeat(40), TOKEN + "x", TOKEN.slice(1)]) expect((await get("/siri/stop-monitoring?MonitoringRef=32902", t)).status).toBe(401);
  expect(seen.length).toBe(0);
});

test("a stop: MoT gets <base>/2.8/json?Key=...&MonitoringRef=..., the client gets MoT's JSON", async () => {
  const r = await get("/siri/stop-monitoring?MonitoringRef=32902");
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ Siri: { ServiceDelivery: {} } });
  expect(seen.at(-1)).toBe(`/base/2.8/json?Key=${KEY}&MonitoringRef=32902`);
});

test("the same request within 10 seconds is answered from the cache, in any parameter order", async () => {
  const before = seen.length;
  await get("/siri/stop-monitoring?MonitoringRef=11111&LineRef=5");
  const r = await get("/siri/stop-monitoring?LineRef=5&MonitoringRef=11111");
  expect(seen.length).toBe(before + 1);
  expect(r.headers.get("age")).not.toBeNull();
});

test("requests the ICD does not allow: 400, and MoT is not asked", async () => {
  const before = seen.length;
  for (const q of [
    "", // no MonitoringRef
    "MonitoringRef=32902&Key=abc", // a parameter that is not the client's
    "MonitoringRef=32902&MonitoringRef=1",
    "MonitoringRef=1,2&LineRef=5,6", // 7.9.5
    "MonitoringRef=all", // 7.14.1
    "MonitoringRef=AllActiveTripsFilter&LineRef=5", // 7.18.3
    "MonitoringRef=AllActiveTripsFilter", // MoT answers an empty body
    "MonitoringRef=32902&PreviewInterval=45",
    "MonitoringRef=32902;rm",
    "MonitoringRef=32902&StopVisitDetailLevel=full",
  ]) expect((await get(`/siri/stop-monitoring?${q}`)).status).toBe(400);
  expect(seen.length).toBe(before);
});

test("every ICD parameter passes", async () => {
  const r = await get("/siri/stop-monitoring?MonitoringRef=32902&LineRef=5,6&PreviewInterval=PT45M&StartTime=20261212T090000P02&MaximumStopVisits=5&MaximumStopVisitsPerLine=3&StopVisitDetailLevel=calls&MaximumNumberOfCallsOnwards=2");
  expect(r.status).toBe(200);
  expect((await get("/siri/stop-monitoring?MonitoringRef=AllActiveTripsFilter&StopVisitDetailLevel=normal")).status).toBe(200);
});

test("MoT failing: 502 with no word of MoT's page, its address or the key", async () => {
  reply = (u) => new Response(`error for ${u} key ${KEY}`, { status: 500 });
  const r = await get("/siri/stop-monitoring?MonitoringRef=22222");
  const body = await r.text();
  expect(r.status).toBe(502);
  expect(body).not.toContain(KEY);
  expect(body).not.toContain("127.0.0.1");
});

test("a client that came in over plain http (Cloudflare's X-Forwarded-Proto): 403, and MoT is not asked", async () => {
  const before = seen.length;
  const r = await handle(new Request("http://x/siri/stop-monitoring?MonitoringRef=55555", { headers: { authorization: `Bearer ${TOKEN}`, "x-forwarded-proto": "http" } }), "1.1.1.1");
  expect(r.status).toBe(403);
  expect(seen.length).toBe(before);
});

test("MoT answering 200 with nothing: 502, and the next request asks again", async () => {
  reply = () => new Response("", { status: 200, headers: { "content-type": "application/json" } });
  expect((await get("/siri/stop-monitoring?MonitoringRef=44444")).status).toBe(502);
  const before = seen.length;
  reply = () => Response.json({ Siri: { ServiceDelivery: {} } });
  expect((await get("/siri/stop-monitoring?MonitoringRef=44444")).status).toBe(200);
  expect(seen.length).toBe(before + 1);
});

test("MoT echoing the key in a good answer: the key is blanked", async () => {
  reply = () => Response.json({ ErrorText: `bad key ${KEY}` });
  const body = await (await get("/siri/stop-monitoring?MonitoringRef=33333")).text();
  expect(body).not.toContain(KEY);
  expect(body).toContain("[key]");
});

test("other paths and methods", async () => {
  expect((await get("/siri/other?MonitoringRef=1")).status).toBe(404);
  expect((await get("/")).status).toBe(404);
  const post = await handle(new Request("http://x/siri/stop-monitoring?MonitoringRef=1", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), "1.1.1.1");
  expect(post.status).toBe(405);
});

test("61 requests in a minute from one client: the last is 429; another client is fine", async () => {
  reply = () => Response.json({});
  let last = 0;
  for (let i = 0; i < 61; i++) last = (await get("/siri/stop-monitoring?MonitoringRef=55555", TOKEN, "9.9.9.9")).status;
  expect(last).toBe(429);
  expect((await get("/siri/stop-monitoring?MonitoringRef=55555", TOKEN, "8.8.8.8")).status).toBe(200);
});
