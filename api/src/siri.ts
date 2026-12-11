// MoT's SIRI stop monitoring service (SIRI-SM, ICD version 2.8): checks a
// request against the ICD, asks MoT, and keeps each answer for a few seconds.
//
// MoT answers only from guy-cloud's address and only with Nativ's key, so the
// key and MoT's address stay here, in the environment (from Infisical). They
// never appear in an answer or a log line.
//
// The ICD: https://www.gov.il/BlobFolder/generalpage/real_time_information_siri/he/ICD_SM_28_32.pdf

const BASE = (process.env.MOT_SIRI_BASE_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.MOT_SIRI_KEY ?? "";

export const siriConfigured = () => BASE !== "" && KEY !== "";

// The request parameters of ICD section 7.10, each with the values it takes.
const stopCodes = /^\d{1,6}(,\d{1,6}){0,19}$/; // up to 20 stops
const lineRefs = /^\d{1,7}(,\d{1,7}){0,19}$/;
const count = /^[1-9]\d{0,3}$/;
const PARAMS: Record<string, RegExp> = {
  MonitoringRef: /^(\d{1,6}(,\d{1,6}){0,19}|all|AllActiveTripsFilter|AllPlannedTripsFilter)$/,
  LineRef: lineRefs,
  PreviewInterval: /^PT(?=\d)(\d{1,2}H)?(\d{1,3}M)?(\d{1,4}S)?$/, // an xsd:duration, "PT45M"
  StartTime: /^\d{8}T\d{6}P\d{2}$/, // section 7.11: 20181125T214953P02
  MaximumStopVisits: count,
  MaximumStopVisitsPerLine: count,
  StopVisitDetailLevel: /^(normal|calls)$/,
  MaximumNumberOfCallsOnwards: count,
};

// The snapshot filters (sections 7.15 to 7.17): MoT makes a new snapshot every
// 15, 30 or 60 seconds, and asks for at least 15 seconds between requests
// (7.18.2). One stop's answer is kept 10 seconds: a board refreshes about that
// often, and riders looking at the same stop share one request to MoT.
const STOP_SECONDS = 10;
function keepSeconds(p: URLSearchParams): number {
  const ref = p.get("MonitoringRef");
  if (ref === "AllPlannedTripsFilter") return 60;
  if (ref === "AllActiveTripsFilter") return p.get("StopVisitDetailLevel") === "calls" ? 30 : 15;
  return STOP_SECONDS;
}

export class BadRequest extends Error {}
export class Upstream extends Error {}

// The request as MoT should get it, or why not (ICD sections 7.9, 7.14, 7.18).
export function checkRequest(query: URLSearchParams): URLSearchParams {
  const out = new URLSearchParams();
  for (const [name, value] of query) {
    const rule = PARAMS[name];
    if (!rule) throw new BadRequest(`unknown parameter ${name}`);
    if (out.has(name)) throw new BadRequest(`${name} given twice`);
    if (!rule.test(value)) throw new BadRequest(`bad value for ${name}`);
    out.set(name, value);
  }
  const ref = out.get("MonitoringRef");
  if (!ref) throw new BadRequest("MonitoringRef is required");
  const line = out.get("LineRef");
  if (ref === "all" && (!line || line.includes(","))) throw new BadRequest("MonitoringRef=all needs one LineRef");
  if (stopCodes.test(ref) && ref.includes(",") && line?.includes(",")) throw new BadRequest("several stops and several lines together are not allowed (ICD 7.9.5)");
  if (ref.startsWith("All") && [...out.keys()].some((k) => k !== "MonitoringRef" && k !== "StopVisitDetailLevel"))
    throw new BadRequest("a snapshot takes only StopVisitDetailLevel (ICD 7.18.3)");
  // Every snapshot example in the ICD (7.12.12 to 7.12.14) names the level, and
  // without it MoT answers 200 with an empty body (seen on 2026-12-12).
  if (ref.startsWith("All") && !out.has("StopVisitDetailLevel"))
    throw new BadRequest("a snapshot needs StopVisitDetailLevel=normal or calls (ICD 7.12.12)");
  out.sort(); // one cache entry per request, whatever the order
  return out;
}

type Answer = { body: Uint8Array; at: number };
const kept = new Map<string, Answer>();
const asking = new Map<string, Promise<Answer>>();

// Drop old answers every minute, so the cache never grows with every stop
// ever asked for.
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of kept) if (now - a.at > 60_000) kept.delete(k);
}, 60_000).unref();

// MoT's JSON for a checked request, and how old it is in seconds.
export async function stopMonitoring(params: URLSearchParams): Promise<{ body: Uint8Array; age: number }> {
  const key = params.toString();
  const now = Date.now();
  const have = kept.get(key);
  if (have && now - have.at < keepSeconds(params) * 1000) return { body: have.body, age: Math.floor((now - have.at) / 1000) };
  let pending = asking.get(key);
  if (!pending) {
    pending = ask(params).finally(() => asking.delete(key));
    asking.set(key, pending);
  }
  const answer = await pending;
  kept.set(key, answer);
  return { body: answer.body, age: 0 };
}

async function ask(params: URLSearchParams): Promise<Answer> {
  // Section 7.8: <base address>/2.8/json?Key=...&<parameters>
  const url = `${BASE}/2.8/json?Key=${encodeURIComponent(KEY)}&${params}`;
  const snapshot = params.get("MonitoringRef")!.startsWith("All");
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(snapshot ? 30_000 : 8_000) });
  } catch (e) {
    // The error can quote the address, so only its kind goes out.
    throw new Upstream(e instanceof Error && e.name === "TimeoutError" ? "MoT did not answer in time" : "MoT could not be reached");
  }
  if (!res.ok) {
    await res.body?.cancel(); // its text is not passed on: it could quote the request
    throw new Upstream(`MoT answered ${res.status}`);
  }
  let text = await res.text();
  // MoT says 200 with nothing in it for some requests; a client gets told, and
  // nothing is kept.
  if (!text.trim()) throw new Upstream("MoT answered with nothing");
  // MoT should never echo the key, but if it ever did, it goes no further.
  if (text.includes(KEY)) text = text.replaceAll(KEY, "[key]");
  return { body: new TextEncoder().encode(text), at: Date.now() };
}
