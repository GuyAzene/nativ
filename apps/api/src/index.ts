import { Hono } from "hono";
import { logger } from "hono/logger";
import healthRoutes from "./routes/health";
import stopsRoutes from "./routes/stops";
import planRoutes from "./routes/plan";

const app = new Hono();

app.use("*", logger());

app.route("/health", healthRoutes);
app.route("/stops", stopsRoutes);
app.route("/plan", planRoutes);

const port = Number(process.env.PORT ?? 3000);

console.log(`API listening on http://localhost:${port}`);

export default {
  port,
  fetch: app.fetch,
};
