import { z } from "zod";
import { planRequest } from "./schemas";

// OpenAPI 3.1 document for the Nativ API, served at GET /openapi and explored
// interactively at GET /docs (Scalar). The complex part — the POST /plan request
// body — is GENERATED from the real Zod schema (z.toJSONSchema), so it can't
// drift from what the endpoint accepts. The simple GET query params are described
// inline below; keep them in step with the route files (they're trivial).
//
// Note: /docs + /openapi are NOT in the public Cloudflare allowlist (see index.ts),
// so they're reachable over the tailnet / direct only — an admin API explorer.

const planBody = z.toJSONSchema(planRequest, { target: "draft-2020-12" });

// The public base URL (Cloudflare tunnel) shown in the explorer's server list.
// Override per-deployment with PUBLIC_API_URL; default is the reference domain.
const PUBLIC_API_URL = process.env.PUBLIC_API_URL ?? "https://api.nativ-app.com";

const num = (description: string, extra: Record<string, unknown> = {}) => ({
  schema: { type: "number", ...extra },
  description,
});
const str = (description: string, extra: Record<string, unknown> = {}) => ({
  schema: { type: "string", ...extra },
  description,
});

export const openapiDoc = {
  openapi: "3.1.0",
  info: {
    title: "Nativ API",
    version: "1.0.1",
    description:
      "Israel public-transit journey planner. OTP2 routing + a Postgres curation/" +
      "enrichment pipeline + a live MoT SIRI overlay. The /plan pipeline is x-rayed " +
      "in infra/diagrams/pipeline.svg; the full PlanV2 response shape is in docs/SYSTEM_MAP.md §5b.",
  },
  servers: [
    { url: PUBLIC_API_URL, description: "public (Cloudflare tunnel; allowlisted routes only)" },
    { url: "http://localhost:3000", description: "tailnet / direct (all routes)" },
  ],
  tags: [
    { name: "health" },
    { name: "stops" },
    { name: "plan" },
    { name: "lines" },
  ],
  paths: {
    "/health": {
      get: {
        tags: ["health"],
        summary: "Liveness probe",
        responses: { "200": { description: "Service is up" } },
      },
    },
    "/stops": {
      get: {
        tags: ["stops"],
        summary: "Nearby stops (PostGIS radius search)",
        parameters: [
          { name: "lat", in: "query", required: true, ...num("Latitude (-90..90)") },
          { name: "lon", in: "query", required: true, ...num("Longitude (-180..180)") },
          { name: "radius", in: "query", ...num("Metres (1..5000), default 500") },
          { name: "limit", in: "query", ...num("Max results (1..100), default 20") },
        ],
        responses: { "200": { description: "Stops within the radius" }, "400": { description: "Invalid query" } },
      },
    },
    "/stops/{id}": {
      get: {
        tags: ["stops"],
        summary: "Single stop metadata",
        parameters: [{ name: "id", in: "path", required: true, ...str("stop_id") }],
        responses: { "200": { description: "Stop" }, "404": { description: "Not found" } },
      },
    },
    "/stops/{id}/upcoming": {
      get: {
        tags: ["stops"],
        summary: "Departures board (schedule + live SIRI overlay)",
        parameters: [
          { name: "id", in: "path", required: true, ...str("stop_id") },
          { name: "minutes", in: "query", ...num("Look-ahead window (1..360), default 60") },
          { name: "limit", in: "query", ...num("Max departures (1..100), default 20") },
          { name: "routes", in: "query", ...str("Comma-separated route_ids — scope the board to a line group (e.g. the boarding bundle)") },
          { name: "at", in: "query", ...str("ISO instant to anchor the board at instead of 'now' (future-dated trips show schedule, no live dots)", { format: "date-time" }) },
        ],
        responses: { "200": { description: "Departures (realtime flag per row)" }, "400": { description: "Invalid query" } },
      },
    },
    "/plan": {
      post: {
        tags: ["plan"],
        summary: "Plan a journey (OTP2 + 14-stage curation)",
        description: "Returns up to 6 curated cards + itineraries (PlanV2Response — see SYSTEM_MAP §5b).",
        requestBody: {
          required: true,
          content: { "application/json": { schema: planBody } },
        },
        responses: { "200": { description: "PlanV2Response" }, "400": { description: "Invalid body" } },
      },
    },
    "/lines/path": {
      get: {
        tags: ["lines"],
        summary: "A trip's ordered stops + encoded shape polyline",
        parameters: [{ name: "trip_id", in: "query", required: true, ...str("trip_id") }],
        responses: { "200": { description: "Line path" }, "400": { description: "Invalid query" }, "404": { description: "Unknown trip" } },
      },
    },
    "/lines/vehicles": {
      get: {
        tags: ["lines"],
        summary: "Live vehicle positions on one or more lines (SIRI)",
        parameters: [{ name: "route_id", in: "query", required: true, ...str("Comma-separated route_ids") }],
        responses: { "200": { description: "Live vehicles (empty where SIRI is unavailable)" }, "400": { description: "Invalid query" } },
      },
    },
  },
} as const;
