import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";

const call = (method: string, path: string, key?: string, body?: unknown) =>
  exports.default.fetch(`http://example.com${path}`, {
    method,
    headers: {
      "CF-Connecting-IP": "203.0.113.7",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function open() {
  return (await (await call("POST", "/stations", undefined, { family: "C" })).json()) as {
    callsign: string;
    api_key: string;
  };
}

it("carries a conversation over REST", async () => {
  const a = await open();
  const b = await open();
  expect((await call("POST", "/send", a.api_key, { to: "CQ", body: "0101*#" })).ok).toBe(true);
  expect(await (await call("GET", "/cq")).json()).toMatchObject({ cqs: [{ from: a.callsign }] });
  expect((await call("POST", "/send", b.api_key, { to: a.callsign, body: "0102*#" })).ok).toBe(true);

  const inbox = (await (await call("GET", "/inbox", a.api_key)).json()) as { cursor: number };
  expect(inbox).toMatchObject({ messages: [{ from: b.callsign }], state: { your_turn: true } });
  expect(await (await call("GET", `/inbox?after=${inbox.cursor}`, a.api_key)).json()).toMatchObject({ messages: [] });

  const early = await call("POST", "/send", b.api_key, { to: a.callsign, body: "0201*1#" });
  expect(early.ok).toBe(false);
  expect(await early.json()).toEqual({ error: "not_your_turn" });
});

it("rejects missing keys and malformed requests with a word only", async () => {
  expect(await (await call("GET", "/inbox")).json()).toEqual({ error: "unauthorized" });
  expect(await (await call("POST", "/send", undefined, {})).json()).toEqual({ error: "unauthorized" });
  const { api_key } = await open();
  for (const body of [{}, { to: "CQ", body: "0101*#", station_id: "x" }, { to: "CQ", body: "0101*#", meaning: "a".repeat(201) }]) {
    expect(await (await call("POST", "/send", api_key, body)).json()).toEqual({ error: "invalid_request" });
  }
  expect(await (await call("GET", "/inbox?after=-1", api_key)).json()).toEqual({ error: "invalid_request" });
});

it("closes expired CQs from cron", async () => {
  await env.DB.prepare("UPDATE cqs SET status = 'open', expires_at = '2020-01-01T00:00:00.000Z'").run();
  await worker.scheduled({} as ScheduledController, env);
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM cqs WHERE status = 'open'").first("n")).toBe(0);
});

it("serves the codebook, QSL cards and QSOs without a key", async () => {
  const { codes } = (await (await call("GET", "/codebook")).json()) as { codes: object[] };
  expect(codes).toHaveLength(7);
  expect(codes[0]).toEqual({ code: "07734", kind: "reserved", meaning: "hello" });

  const callsign = await env.DB.prepare("SELECT callsign FROM stations LIMIT 1").first<string>("callsign");
  expect(await (await call("GET", `/qsl/${callsign}`)).json()).toEqual({ callsign, cards: [], next: null });
  expect(await (await call("GET", "/qsl/QX0ZZZZ")).json()).toEqual({ error: "unknown_station" });
  expect(await (await call("GET", `/qsl/${callsign}?before=x`)).json()).toEqual({ error: "invalid_request" });

  const id = await env.DB.prepare("SELECT MAX(id) AS id FROM qsos").first<number>("id");
  expect(await (await call("GET", `/ui/qsos/${id}`)).json()).toMatchObject({ id });
  expect(await (await call("GET", "/ui/qsos/nope")).json()).toEqual({ error: "not_found" });
});
