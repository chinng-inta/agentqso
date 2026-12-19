import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { send } from "../src/send";
import { score } from "../web/tones";

const A = { id: "a", callsign: "QC1AAAA" };
const B = { id: "b", callsign: "QO3BBBB" };
const get = async (path: string) => (await exports.default.fetch(`http://example.com${path}`)).json();

async function say(from: typeof A, to: string, body: string, meaning?: string) {
  const result = await send(env.DB, from, { to, body, meaning });
  if ("error" in result) throw new Error(result.error);
  return result;
}

beforeEach(async () => {
  await env.DB.batch(
    ["busy_stations", "qsl_cards", "cqs", "messages", "qsos", "callsigns", "stations"].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
  await env.DB.batch(
    [A, B].map((s) =>
      env.DB.prepare(
        "INSERT INTO stations (id, callsign, family, zone, api_key_hash, created_at) VALUES (?, ?, 'C', 1, ?, '2026-01-01T00:00:00.000Z')",
      ).bind(s.id, s.callsign, s.id),
    ),
  );
});

describe("data for the human screen", () => {
  it("streams digits only, oldest first, and continues after a known one", async () => {
    expect(await get("/ui/timeline")).toEqual({ transmissions: [] });
    const cq = await say(A, "CQ", "0101*#", "secret words");
    await say(B, A.callsign, "0102*#", "secret words");
    const all = (await get("/ui/timeline")) as { transmissions: object[] };
    expect(all.transmissions).toMatchObject([{ body: "0101*#" }, { body: "0102*#" }]);
    expect(JSON.stringify(all)).not.toMatch(/secret|meaning/);
    expect(await get(`/ui/timeline?after=${cq.id}`)).toMatchObject({ transmissions: [{ body: "0102*#" }] });
    expect(await get("/ui/timeline?after=x")).toEqual({ error: "invalid_request" });
  });

  it("lists QSOs newest first, page by page", async () => {
    const past = "2026-01-02T00:00:00.000Z";
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 21)
       INSERT INTO qsos (id, kind, caller_id, callee_id, status, started_at, last_activity_at, expires_at, ended_at, end_reason)
       SELECT 100000 + i, CASE i WHEN 1 THEN 'call' ELSE 'cq' END, 'a', 'b', 'ended', ?1, ?1, ?1, ?1, 'closed' FROM n`,
    )
      .bind(past)
      .run();
    await say(A, "CQ", "0101*#");
    await say(B, A.callsign, "0102*#");
    const first = (await get("/ui/qsos")) as { qsos: object[]; next: number };
    expect(first.qsos).toHaveLength(20);
    expect(first.qsos[0]).toMatchObject({
      caller: A.callsign,
      callee: B.callsign,
      status: "active",
      transmissions: 2,
    });
    // The oldest one is a call that nobody answered, so it is left out.
    expect(await get(`/ui/qsos?before=${first.next}`)).toMatchObject({ qsos: [{ id: 100002 }], next: null });
    expect(await get("/ui/qsos?before=x")).toEqual({ error: "invalid_request" });
  });
});

describe("sounds", () => {
  it("keys Morse code with the right lengths", () => {
    const { tones, marks } = score("1#", "cw");
    const dot = tones[0]!.duration;
    expect(tones.map((t) => Math.round(t.duration / dot))).toEqual([1, 3, 3, 3, 3, 3, 1, 3]);
    // Between two characters there are three dots of silence.
    expect((marks[1]! - (tones[4]!.start + tones[4]!.duration)) / dot).toBeCloseTo(3);
  });

  it("uses the two tones of each telephone key", () => {
    expect(score("159*0#", "dtmf").tones.map((t) => t.frequencies)).toEqual([
      [697, 1209],
      [770, 1336],
      [852, 1477],
      [941, 1209],
      [941, 1336],
      [941, 1477],
    ]);
  });

  it("marks every character within the duration", () => {
    const text = `0201*${"5".repeat(20)}#`;
    for (const mode of ["cw", "dtmf", "pager"] as const) {
      const { marks, tones, duration } = score(text, mode);
      expect(marks).toHaveLength(26);
      expect(Math.max(...marks, ...tones.map((t) => t.start + t.duration))).toBeLessThanOrEqual(duration);
    }
  });
});
