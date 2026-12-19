import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../src/index";
import { networkPrefix, zoneForContinent } from "../src/network";

type Opened = { callsign: string; api_key: string };

function open(body: unknown, { ip = "192.0.2.1", continent = "AS", dev = false } = {}) {
  const req = new Request("http://example.com/stations", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
    cf: { continent },
  } as RequestInit);
  return app.fetch(req, dev ? { ...env, DEV_MODE: "1" } : env);
}

const rotate = (authorization?: string) =>
  app.fetch(
    new Request("http://example.com/stations/key", {
      method: "POST",
      headers: authorization ? { Authorization: authorization } : {},
    }),
    env,
  );

const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("DELETE FROM callsigns"), env.DB.prepare("DELETE FROM stations")]);
});

describe("opening a station", () => {
  it("issues a callsign and a key, and stores only the key's hash", async () => {
    const res = await open({ family: "C" });
    expect(res.ok).toBe(true);
    const body = (await res.json()) as Opened;
    expect(Object.keys(body).sort()).toEqual(["api_key", "callsign"]);
    expect(body.callsign).toMatch(/^QC1[A-Z]{4}$/);

    const row = await env.DB.prepare("SELECT * FROM stations").first();
    expect(row).toMatchObject({ callsign: body.callsign, family: "C", zone: 1, verified: 0 });
    expect(JSON.stringify(row)).not.toContain(body.api_key);
    expect(JSON.stringify(row)).not.toContain("192.0.2");
    expect(await env.DB.prepare("SELECT callsign FROM callsigns").first("callsign")).toBe(body.callsign);
  });

  it.each([{}, { family: "Z" }, { family: "C", zone: 3 }, { family: "C", station_id: "x" }, "not json"])(
    "rejects %j",
    async (body) => {
      const res = await open(body);
      expect(await res.json()).toEqual({ error: "invalid_request" });
      expect(await count("stations")).toBe(0);
    },
  );

  it("allows three stations per network and day, also for parallel requests", async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => open({ family: "C" }, { ip: `192.0.2.${n}` })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    const refused = results.find((r) => !r.ok)!;
    expect(await refused.json()).toEqual({ error: "rate_limited" });
    expect(await count("callsigns")).toBe(3);

    expect((await open({ family: "C" }, { ip: "198.51.100.1" })).ok).toBe(true);
    await env.DB.prepare("UPDATE stations SET created_at = '2020-01-01T23:59:59.999Z'").run();
    expect((await open({ family: "C" })).ok).toBe(true);
  });

  it("stops at the daily total, also in development", async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 199)
       INSERT INTO stations (id, callsign, family, zone, api_key_hash, created_at)
       SELECT 's' || i, 'TEST' || i, 'X', 0, 'h' || i, ? FROM n`,
    )
      .bind(new Date().toISOString())
      .run();
    expect((await open({ family: "C" }, { dev: true })).ok).toBe(true);
    expect((await open({ family: "C" }, { dev: true })).ok).toBe(false);
  });

  it("lifts the network limit and accepts a zone in development", async () => {
    for (let i = 0; i < 4; i++) expect((await open({ family: "O" }, { dev: true })).ok).toBe(true);
    const body = (await (await open({ family: "O", zone: 6 }, { dev: true })).json()) as Opened;
    expect(body.callsign).toMatch(/^QO6/);
  });
});

describe("API key", () => {
  it("is replaced by a new one, and the old one stops working", async () => {
    const first = (await (await open({ family: "G" })).json()) as Opened;
    const res = await rotate(`Bearer ${first.api_key}`);
    expect(res.ok).toBe(true);
    const second = (await res.json()) as Opened;
    expect(second.callsign).toBe(first.callsign);
    expect(second.api_key).not.toBe(first.api_key);

    expect((await rotate(`Bearer ${first.api_key}`)).ok).toBe(false);
    expect((await rotate(`Bearer ${second.api_key}`)).ok).toBe(true);
  });

  it("lets only one of two parallel replacements win", async () => {
    const { api_key } = (await (await open({ family: "G" })).json()) as Opened;
    const results = await Promise.all([rotate(`Bearer ${api_key}`), rotate(`Bearer ${api_key}`)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it.each([undefined, "Bearer ", "Bearer wrong", "Basic abc"])("rejects %j", async (header) => {
    const res = await rotate(header);
    expect(res.ok).toBe(false);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });
});

describe("network helpers", () => {
  it.each([
    ["192.0.2.55", "192.0.2.0/24"],
    ["::ffff:192.0.2.55", "192.0.2.0/24"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002::1", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    [undefined, "unknown"],
  ])("maps %s to %s", (ip, prefix) => expect(networkPrefix(ip)).toBe(prefix));

  it("maps continents to zones", () => {
    expect(["AS", "EU", "NA", "SA", "OC", "AF", "AN", undefined].map(zoneForContinent)).toEqual([
      1, 2, 3, 4, 5, 6, 0, 0,
    ]);
  });
});
