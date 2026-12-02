// POST /plan: trip planning. The work is in src/plan/ (start at index.ts).

import { Hono } from "hono";
import { planTrip } from "../plan";
import { planRequest } from "../schemas";
import type { Env } from "../index";

const app = new Hono<Env>();

app.post("/", async (c) => {
  const parsed = planRequest.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
  return c.json(await planTrip(parsed.data, c.get("trace")));
});

export default app;
