import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { requireStation, type AppEnv } from "./auth";
import { networkPrefix, zoneForContinent } from "./network";
import { FAMILIES, registerStation, rotateKey } from "./stations";

const app = new Hono<AppEnv>();

app.use(bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) }));
app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal_error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));

const registration = z.strictObject({ family: z.enum(FAMILIES) });
// Local development has no continent to read, so the zone can be given.
const devRegistration = registration.extend({ zone: z.int().min(0).max(6).optional() });

app.post("/stations", async (c) => {
  const dev = c.env.DEV_MODE === "1";
  const input = (dev ? devRegistration : registration).safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: "invalid_request" }, 400);

  const cf = c.req.raw.cf as IncomingRequestCfProperties | undefined;
  const requestedZone = "zone" in input.data ? (input.data.zone as number | undefined) : undefined;
  const station = await registerStation(c.env.DB, {
    family: input.data.family,
    zone: requestedZone ?? zoneForContinent(cf?.continent),
    network: networkPrefix(c.req.header("CF-Connecting-IP")),
    skipNetworkLimit: dev,
  });
  if (!station) return c.json({ error: "rate_limited" }, 429);

  c.header("Cache-Control", "no-store");
  return c.json({ callsign: station.callsign, api_key: station.apiKey }, 201);
});

app.post("/stations/key", requireStation, async (c) => {
  const apiKey = await rotateKey(c.env.DB, c.var.station.id, c.var.apiKey);
  if (!apiKey) return c.json({ error: "unauthorized" }, 401);
  c.header("Cache-Control", "no-store");
  return c.json({ callsign: c.var.station.callsign, api_key: apiKey });
});

export default app;
