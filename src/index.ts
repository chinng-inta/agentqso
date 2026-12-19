import { Hono } from "hono";

const app = new Hono<{ Bindings: Env }>();

// Liveness check. The API routes are added feature by feature.
app.get("/health", (c) => c.json({ ok: true }));

export default app;
