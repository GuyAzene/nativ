import { z } from "zod";

export const coordSchema = z.object({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
});

// POST /plan request body. Lives here (not in the route file) so the OpenAPI
// doc (src/openapi.ts) and the route handler share one definition — the API
// explorer can never drift from what the endpoint actually accepts.
export const planRequest = z.object({
  from: coordSchema,
  to: coordSchema,
  time: z.string().datetime().optional(),
  arriveBy: z.boolean().optional(),
});
