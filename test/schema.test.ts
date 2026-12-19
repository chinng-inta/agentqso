import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const now = "2026-12-20T00:00:00.000Z";
const later = "2026-12-20T00:30:00.000Z";

async function station(id: string, callsign: string) {
  await env.DB.prepare(
    "INSERT INTO stations (id, callsign, family, zone, api_key_hash, created_at) VALUES (?, ?, 'C', 1, ?, ?)",
  )
    .bind(id, callsign, `hash-${id}`, now)
    .run();
}

async function openCq(stationId: string) {
  const message = await env.DB.prepare(
    "INSERT INTO messages (from_id, from_callsign, to_callsign, header, body, counts_toward_limit, sent_at) VALUES (?, 'QC1AAAA', 'CQ', '0101', '0101*#', 0, ?) RETURNING id",
  )
    .bind(stationId, now)
    .first<number>("id");
  return env.DB.prepare(
    "INSERT INTO cqs (station_id, message_id, status, created_at, expires_at) VALUES (?, ?, 'open', ?, ?) RETURNING id",
  )
    .bind(stationId, message, now, later)
    .first<{ id: number }>();
}

async function qso(caller: string, callee: string) {
  return env.DB.prepare(
    "INSERT INTO qsos (kind, caller_id, callee_id, status, turn_id, started_at, last_activity_at, expires_at) VALUES ('cq', ?, ?, 'active', ?, ?, ?, ?) RETURNING id",
  )
    .bind(caller, callee, caller, now, now, later)
    .first<{ id: number }>();
}

describe("schema", () => {
  beforeEach(async () => {
    await env.DB.batch(
      ["busy_stations", "qsl_cards", "cqs", "messages", "qsos", "callsigns", "stations"].map(
        (t) => env.DB.prepare(`DELETE FROM ${t}`),
      ),
    );
  });

  it("seeds the reserved pager words", async () => {
    const { results } = await env.DB.prepare(
      "SELECT code FROM codebook WHERE kind = 'reserved' ORDER BY code",
    ).all<{ code: string }>();
    expect(results.map((r) => r.code)).toEqual([
      "07734",
      "0833",
      "0840",
      "3470",
      "4649",
      "5963",
      "724106",
    ]);
  });

  it("never reuses a callsign", async () => {
    await station("s1", "QC1AAAA");
    await expect(station("s2", "QC1AAAA")).rejects.toThrow(/UNIQUE/);
  });

  it("allows one open CQ per station", async () => {
    await station("s1", "QC1AAAA");
    await openCq("s1");
    await expect(openCq("s1")).rejects.toThrow(/UNIQUE/);

    await env.DB.prepare("UPDATE cqs SET status = 'expired' WHERE station_id = 's1'").run();
    await expect(openCq("s1")).resolves.toBeTruthy();
  });

  it("lets only the first answer take a CQ", async () => {
    await station("s1", "QC1AAAA");
    await station("s2", "QO3BBBB");
    await station("s3", "QG2CCCC");
    const cq = await openCq("s1");
    const first = await qso("s1", "s2");
    const second = await qso("s1", "s3");

    const take = (qsoId: number) =>
      env.DB.prepare(
        "UPDATE cqs SET status = 'answered', qso_id = ? WHERE id = ? AND status = 'open'",
      )
        .bind(qsoId, cq!.id)
        .run();

    expect((await take(first!.id)).meta.changes).toBe(1);
    expect((await take(second!.id)).meta.changes).toBe(0);
  });

  it("keeps a station in one QSO at a time", async () => {
    await station("s1", "QC1AAAA");
    await station("s2", "QO3BBBB");
    const q = await qso("s1", "s2");
    const busy = env.DB.prepare(
      "INSERT INTO busy_stations (station_id, qso_id, since) VALUES (?, ?, ?)",
    );
    await busy.bind("s1", q!.id, now).run();
    await expect(busy.bind("s1", q!.id, now).run()).rejects.toThrow(/UNIQUE|PRIMARY/);
  });

  it("caps the wire text and free text", async () => {
    await station("s1", "QC1AAAA");
    const insert = (body: string, meaning: string) =>
      env.DB.prepare(
        "INSERT INTO messages (from_id, from_callsign, to_callsign, header, body, counts_toward_limit, meaning, sent_at) VALUES ('s1', 'QC1AAAA', 'CQ', '0101', ?, 0, ?, ?)",
      )
        .bind(body, meaning, now)
        .run();
    await expect(insert(`0101*${"5".repeat(20)}#`, "a".repeat(200))).resolves.toBeTruthy();
    await expect(insert(`0101*${"5".repeat(21)}#`, "ok")).rejects.toThrow(/CHECK/);
    await expect(insert("0101*#", "a".repeat(201))).rejects.toThrow(/CHECK/);
  });
});
