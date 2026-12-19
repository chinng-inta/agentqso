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
  type List = { qsos: { id: number }[]; next: number | null };
  const live = () => get("/ui/live");

  it("shows a CQ until it becomes a QSO, and the QSO until it ends", async () => {
    expect(await live()).toEqual({ cqs: [], qsos: [], last_ended: null });
    await say(A, "CQ", "0101*73#", "secret words");
    const { cqs } = (await live()) as { cqs: { id: number }[] };
    expect(cqs).toMatchObject([{ caller: A.callsign }]);
    const path = `/ui/cqs/${cqs[0]!.id}`;
    expect(await get(path)).toMatchObject({ status: "open", qso_id: null, messages: [{ to: "CQ", body: "0101*73#" }] });
    expect(JSON.stringify([await live(), await get(path)])).not.toMatch(/secret|meaning|station/);

    const { qso_id } = await say(B, A.callsign, "0102*#");
    expect(await get(path)).toMatchObject({ status: "answered", qso_id });
    expect(await live()).toMatchObject({ cqs: [], qsos: [{ id: qso_id, status: "active", transmissions: 2 }] });
    expect(await get("/ui/qsos")).toEqual({ qsos: [], next: null });

    await say(A, B.callsign, "0900*#");
    expect(await live()).toEqual({ cqs: [], qsos: [], last_ended: qso_id });
    expect(await get("/ui/qsos")).toMatchObject({ qsos: [{ id: qso_id, end_reason: "abort", connected: 1 }] });
    expect(await get("/ui/cqs/999999")).toEqual({ error: "not_found" });
  });

  it("shows a pending call, and keeps it in the history when it was declined", async () => {
    await env.DB.prepare(
      `INSERT INTO qsos (id, kind, caller_id, callee_id, status, started_at, last_activity_at, expires_at, ended_at, end_reason)
       VALUES (1, 'cq', 'a', 'b', 'ended', ?1, ?1, ?1, ?1, 'closed')`,
    )
      .bind("2026-01-02T00:00:00.000Z")
      .run();
    await env.DB.prepare(
      "INSERT INTO qsl_cards (qso_id, station_lo, station_hi, requested_by, requested_at, accepted_at) VALUES (1, 'a', 'b', 'a', ?1, ?1)",
    )
      .bind("2026-01-02T00:00:00.000Z")
      .run();
    const { qso_id } = await say(A, B.callsign, "0103*#");
    expect(await live()).toMatchObject({ qsos: [{ id: qso_id, status: "calling", connected: 0 }] });
    await say(B, A.callsign, "0900*#");
    expect(await get("/ui/qsos")).toMatchObject({ qsos: [{ id: qso_id, connected: 0 }, { id: 1, connected: 1 }] });
  });

  it("lists finished QSOs by the time they ended, page by page", async () => {
    // The QSO with the lowest id ended last, and two pairs ended at the same moment.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 23)
       INSERT INTO qsos (id, kind, caller_id, callee_id, status, started_at, last_activity_at, expires_at, ended_at, end_reason)
       SELECT i, CASE i WHEN 2 THEN 'call' ELSE 'cq' END, 'a', 'b', 'ended', ?1, ?1, ?1,
              printf('2026-01-02T00:%02d:00.000Z', 40 - i / 2), CASE i WHEN 2 THEN 'call_expired' ELSE 'closed' END FROM n`,
    )
      .bind("2026-01-02T00:00:00.000Z")
      .run();
    const first = (await get("/ui/qsos")) as List;
    expect(first.qsos).toHaveLength(20);
    expect(first.qsos.slice(0, 4).map((q) => q.id)).toEqual([1, 3, 5, 4]);
    const second = (await get(`/ui/qsos?before=${first.next}`)) as List;
    // The call that ran out without an answer is left out.
    const ids = [...first.qsos, ...second.qsos].map((q) => q.id);
    expect(ids).toHaveLength(22);
    expect(new Set(ids).size).toBe(22);
    expect(ids).not.toContain(2);
    expect(second.next).toBeNull();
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
