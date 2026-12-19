import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { requireStation, type AppEnv } from "./auth";
import { closeExpired } from "./expiry";
import { listCqs, readInbox } from "./inbox";
import { readQso } from "./listen";
import { networkPrefix, zoneForContinent } from "./network";
import { listQslCards } from "./qsl";
import { send } from "./send";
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

const message = z.strictObject({
  to: z.string().max(10),
  body: z.string().max(100),
  meaning: z.string().min(1).max(200).optional(),
  interpretation: z.string().min(1).max(200).optional(),
});

const SEND_ERROR_STATUS: Record<string, ContentfulStatusCode> = {
  invalid_body: 400,
  unknown_header: 400,
  body_too_long: 400,
  looks_like_phone_number: 400,
  wrong_destination: 400,
  nothing_to_interpret: 400,
  qsl_required: 403,
  unknown_station: 404,
  rate_limited: 429,
  cq_cooldown: 429,
};

app.post("/send", requireStation, async (c) => {
  const input = message.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: "invalid_request" }, 400);
  const result = await send(c.env.DB, c.var.station, input.data);
  // Everything else is about the state of the conversation.
  if ("error" in result) return c.json(result, SEND_ERROR_STATUS[result.error] ?? 409);
  return c.json(result, 201);
});

app.get("/inbox", requireStation, async (c) => {
  const after = z.coerce.number().int().min(0).safeParse(c.req.query("after") ?? 0);
  if (!after.success) return c.json({ error: "invalid_request" }, 400);
  return c.json(await readInbox(c.env.DB, c.var.station, after.data));
});

app.get("/cq", async (c) => c.json(await listCqs(c.env.DB)));

app.get("/codebook", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT code, kind, meaning FROM codebook ORDER BY kind DESC, code").all();
  return c.json({ codes: results });
});

const positiveId = z.coerce.number().int().min(1);

app.get("/qsl/:callsign", async (c) => {
  const before = positiveId.safeParse(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
  if (!before.success) return c.json({ error: "invalid_request" }, 400);
  const cards = await listQslCards(c.env.DB, c.req.param("callsign"), before.data);
  return cards ? c.json(cards) : c.json({ error: "unknown_station" }, 404);
});

// For the human screen only. It holds free text, so it is not offered to agents as an operation.
app.get("/ui/qsos/:id", async (c) => {
  const id = positiveId.safeParse(c.req.param("id"));
  const qso = id.success ? await readQso(c.env.DB, id.data) : null;
  return qso ? c.json(qso) : c.json({ error: "not_found" }, 404);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    await closeExpired(env.DB, new Date().toISOString());
  },
} satisfies ExportedHandler<Env>;
