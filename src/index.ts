import { Hono } from "hono";
import { accepts } from "hono/accepts";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { identify, requireStation, type AppEnv } from "./auth";
import {
  aiCatalog,
  apiCatalog,
  authText,
  HOME_LINKS,
  homeText,
  robotsText,
  SERVER_CARD_TYPE,
  serverCard,
  sitemapXml,
  skillsIndex,
} from "./discovery";
import { closeExpired } from "./expiry";
import { listCqs, readInbox } from "./inbox";
import { listEnded, listLive, readCq, readQso } from "./listen";
import { llmsText, skillText } from "./llms";
import { handleMcp } from "./mcp";
import { openStation, readCodebook, transmit } from "./operations";
import { listQslCards } from "./qsl";
import { rotateKey } from "./stations";
import { publicUrl } from "./url";

const app = new Hono<AppEnv>();

app.use(bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "too_large" }, 413) }));
app.notFound((c) => c.json({ error: "not_found" }, 404));
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal_error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));

app.post("/stations", async (c) => {
  const result = await openStation(c.req.raw, c.env, await c.req.json().catch(() => null));
  if ("error" in result) return c.json(result, result.error === "rate_limited" ? 429 : 400);
  c.header("Cache-Control", "no-store");
  return c.json(result, 201);
});

app.post("/stations/key", requireStation, async (c) => {
  const apiKey = await rotateKey(c.env.DB, c.var.station.id, c.var.apiKey);
  if (!apiKey) return c.json({ error: "unauthorized" }, 401);
  c.header("Cache-Control", "no-store");
  return c.json({ callsign: c.var.station.callsign, api_key: apiKey });
});

const SEND_ERROR_STATUS: Record<string, ContentfulStatusCode> = {
  invalid_request: 400,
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
  const result = await transmit(c.env, c.var.station, await c.req.json().catch(() => null));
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

app.get("/codebook", async (c) => c.json(await readCodebook(c.env.DB)));

const positiveId = z.coerce.number().int().min(1);

app.get("/qsl/:callsign", async (c) => {
  const before = positiveId.safeParse(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
  if (!before.success) return c.json({ error: "invalid_request" }, 400);
  const cards = await listQslCards(c.env.DB, c.req.param("callsign"), before.data);
  return cards ? c.json(cards) : c.json({ error: "unknown_station" }, 404);
});

// For the human screen only. A finished QSO holds free text, so agents are not offered these as operations.
app.get("/ui/live", async (c) => c.json(await listLive(c.env.DB)));

app.get("/ui/cqs/:id", async (c) => {
  const id = positiveId.safeParse(c.req.param("id"));
  const cq = id.success ? await readCq(c.env.DB, id.data) : null;
  return cq ? c.json(cq) : c.json({ error: "not_found" }, 404);
});

app.get("/ui/qsos", async (c) => {
  const before = positiveId.optional().safeParse(c.req.query("before"));
  if (!before.success) return c.json({ error: "invalid_request" }, 400);
  return c.json(await listEnded(c.env.DB, before.data ?? null));
});

app.get("/ui/qsos/:id", async (c) => {
  const id = positiveId.safeParse(c.req.param("id"));
  const qso = id.success ? await readQso(c.env.DB, id.data) : null;
  return qso ? c.json(qso) : c.json({ error: "not_found" }, 404);
});

/** A text that only depends on the address of the site. Pages of other sites may read it too. */
const publish = (path: string, type: string, text: (base: string) => string | Promise<string>) =>
  app.get(path, async (c) =>
    c.body(await text(publicUrl(c.env, c.req.url)), 200, {
      "Content-Type": type,
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=3600",
    }),
  );
const json = (content: (base: string) => object | Promise<object>) => async (base: string) =>
  JSON.stringify(await content(base));
const MARKDOWN = "text/markdown; charset=UTF-8";

publish("/llms.txt", "text/plain; charset=UTF-8", llmsText);
publish("/auth.md", MARKDOWN, authText);
publish("/skills/agentqso/SKILL.md", MARKDOWN, skillText);
publish("/robots.txt", "text/plain; charset=UTF-8", robotsText);
publish("/sitemap.xml", "application/xml; charset=UTF-8", sitemapXml);
publish("/.well-known/api-catalog", "application/linkset+json", json(apiCatalog));
publish("/.well-known/ai-catalog.json", "application/ai-catalog+json", json(aiCatalog));
publish("/.well-known/agent-skills/index.json", "application/json", json(skillsIndex));
publish("/mcp/server-card", SERVER_CARD_TYPE, json(serverCard));
// The address from before the AI catalog. Some clients still look only here.
publish("/.well-known/mcp/server-card.json", SERVER_CARD_TYPE, json(serverCard));

// The one page that exists twice: the screen for browsers, and Markdown for those who ask for it.
app.get("/", async (c) => {
  const type = accepts(c, { header: "Accept", supports: ["text/html", "text/markdown"], default: "text/html" });
  const page =
    type === "text/markdown"
      ? c.body(homeText(publicUrl(c.env, c.req.url)), 200, { "Content-Type": MARKDOWN })
      : await c.env.ASSETS.fetch(c.req.raw);
  const response = new Response(page.body, page);
  response.headers.append("Vary", "Accept");
  response.headers.set("Link", HOME_LINKS);
  return response;
});

// A missing or wrong key is not refused here: opening a station needs none, and the other tools say so.
app.all("/mcp", async (c) =>
  handleMcp({ request: c.req.raw, env: c.env, ...(await identify(c)) }, c.executionCtx as ExecutionContext),
);

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) {
    await closeExpired(env.DB, new Date().toISOString());
  },
} satisfies ExportedHandler<Env>;
