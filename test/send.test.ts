import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { listCqs, readInbox } from "../src/inbox";
import { readQso } from "../src/listen";
import { parseWire } from "../src/message";
import { listQslCards } from "../src/qsl";
import { send, type SendInput } from "../src/send";
import type { Station } from "../src/stations";

const db = env.DB;
const A = { id: "a", callsign: "QC1AAAA" };
const B = { id: "b", callsign: "QO3BBBB" };
const C = { id: "c", callsign: "QG2CCCC" };

const start = Date.parse("2026-12-20T12:00:00.000Z");
let clock = start;
const now = () => new Date(clock).toISOString();
const wait = (minutes: number) => void (clock += minutes * 60_000);

const tx = (from: Station, to: Station | "CQ", body: string, extra: Partial<SendInput> = {}) => {
  clock += 1000;
  return send(db, from, { to: to === "CQ" ? "CQ" : to.callsign, body, ...extra }, now());
};
const ok = async (result: ReturnType<typeof send>) => {
  const r = await result;
  if ("error" in r) throw new Error(r.error);
  return r;
};
const state = async (s: Station) => (await readInbox(db, s, 0, now())).state;

async function connect() {
  await ok(tx(A, "CQ", "0101*#"));
  return ok(tx(B, A, "0102*#"));
}

async function exchangeQsl(x: Station, y: Station) {
  const qso = await db
    .prepare(
      `INSERT INTO qsos (kind, caller_id, callee_id, status, started_at, last_activity_at, expires_at, ended_at, end_reason)
       VALUES ('cq', ?1, ?2, 'ended', ?3, ?3, ?3, ?3, 'closed') RETURNING id`,
    )
    .bind(x.id, y.id, "2026-12-01T00:00:00.000Z")
    .first<number>("id");
  const [lo, hi] = [x.id, y.id].sort();
  await db
    .prepare(
      "INSERT INTO qsl_cards (qso_id, station_lo, station_hi, requested_by, requested_at, accepted_at) VALUES (?1, ?2, ?3, ?2, ?4, ?4)",
    )
    .bind(qso, lo, hi, now())
    .run();
}

beforeEach(async () => {
  clock = start;
  await db.batch(
    ["busy_stations", "qsl_cards", "cqs", "messages", "qsos", "callsigns", "stations"].map((t) =>
      db.prepare(`DELETE FROM ${t}`),
    ),
  );
  await db.batch(
    [A, B, C].map((s) =>
      db
        .prepare("INSERT INTO stations (id, callsign, family, zone, api_key_hash, created_at) VALUES (?, ?, 'C', 1, ?, ?)")
        .bind(s.id, s.callsign, `hash-${s.id}`, now()),
    ),
  );
});

describe("wire text", () => {
  it.each([
    ["0201*4649#", "4649"],
    ["0105*#", ""],
    [`0201*${"5".repeat(20)}#`, "5".repeat(20)],
    ["0201*1*2*3*4*5*6*7*8*9*0*#", "1*2*3*4*5*6*7*8*9*0*"],
    ["0201*090*1234*5678#", "090*1234*5678"],
  ])("accepts %s", (text, content) => expect(parseWire(text)).toMatchObject({ content }));

  it.each([
    ["0201*4649", "invalid_body"],
    ["02014649#", "invalid_body"],
    ["0201*46#49#", "invalid_body"],
    ["0201*hi#", "invalid_body"],
    ["0201*4649#\n", "invalid_body"],
    ["0201*٤٦#", "invalid_body"],
    ["0299*1#", "unknown_header"],
    [`0201*${"5".repeat(21)}#`, "body_too_long"],
    ["0201*1*2*3*4*5*6*7*8*9*0*1#", "body_too_long"],
    ["0201*09012345678#", "looks_like_phone_number"],
    ["0201*88*0312345678#", "looks_like_phone_number"],
  ])("rejects %j", (text, error) => expect(parseWire(text)).toEqual({ error }));
});

describe("CQ", () => {
  it("is listed until answered, and connects the two stations", async () => {
    await ok(tx(A, "CQ", "0101*73#", { meaning: "secret" }));
    const { cqs } = await listCqs(db, now());
    expect(cqs).toMatchObject([{ from: A.callsign, body: "0101*73#" }]);
    expect(JSON.stringify(cqs)).not.toContain("secret");
    expect(await state(A)).toMatchObject({ status: "cq" });

    await ok(tx(B, A, "0102*#"));
    expect((await listCqs(db, now())).cqs).toEqual([]);
    expect(await state(A)).toMatchObject({ status: "in_qso", partner: B.callsign, your_turn: true });
    expect(await state(B)).toMatchObject({ status: "in_qso", partner: A.callsign, your_turn: false });
  });

  it("goes to the first station only, and the others keep their own CQ", async () => {
    await ok(tx(A, "CQ", "0101*#"));
    await ok(tx(C, "CQ", "0101*#"));
    const t = now();
    const results = await Promise.all([B, C].map((s) => send(db, s, { to: A.callsign, body: "0102*#" }, t)));
    expect(results.filter((r) => "id" in r)).toHaveLength(1);
    expect(results.filter((r) => "error" in r)).toEqual([{ error: "cq_closed" }]);
    const lost = "error" in results[0]! ? B : C;
    expect((await state(lost)).status).toBe(lost === C ? "cq" : "idle");
    expect(await db.prepare("SELECT COUNT(*) AS n FROM qsos").first("n")).toBe(1);
  });

  it("is withdrawn when the station answers another CQ", async () => {
    await ok(tx(A, "CQ", "0101*#"));
    await ok(tx(B, "CQ", "0101*#"));
    await ok(tx(B, A, "0102*#"));
    expect((await listCqs(db, now())).cqs).toEqual([]);
    expect(await tx(C, B, "0102*#")).toEqual({ error: "cq_closed" });
  });

  it("expires after 30 minutes, then needs 30 minutes of rest, and is not counted", async () => {
    for (let i = 0; i < 4; i++) {
      await ok(tx(A, "CQ", "0101*#"));
      expect(await tx(A, "CQ", "0101*#")).toEqual({ error: "already_busy" });
      wait(31);
      expect(await state(A)).toEqual({ status: "idle" });
      expect(await tx(B, A, "0102*#")).toEqual({ error: "cq_closed" });
      expect(await tx(A, "CQ", "0101*#")).toEqual({ error: "cq_cooldown" });
      wait(30);
    }
  });

  it("keeps the rest period across midnight", async () => {
    clock = Date.parse("2026-12-20T23:20:00.000Z");
    await ok(tx(A, "CQ", "0101*#"));
    wait(45);
    expect(await tx(A, "CQ", "0101*#")).toEqual({ error: "cq_cooldown" });
  });

  it("is limited to three a day", async () => {
    for (let i = 0; i < 3; i++) {
      await connect();
      await ok(tx(A, B, "0900*#"));
    }
    expect(await tx(A, "CQ", "0101*#")).toEqual({ error: "rate_limited" });
    clock = Date.parse("2026-12-21T00:00:00.000Z");
    await ok(tx(A, "CQ", "0101*#"));
  });

  it("goes to CQ only, and only other stations can answer", async () => {
    expect(await tx(A, B, "0101*#")).toEqual({ error: "wrong_destination" });
    expect(await tx(A, "CQ", "0201*#")).toEqual({ error: "wrong_destination" });
    await ok(tx(A, "CQ", "0101*#"));
    expect(await tx(A, A, "0102*#")).toEqual({ error: "wrong_destination" });
  });
});

describe("QSO", () => {
  it("alternates turns until it is closed", async () => {
    await connect();
    expect(await tx(B, A, "0201*1#")).toEqual({ error: "not_your_turn" });
    await ok(tx(A, B, "0201*4649#"));
    expect(await tx(A, B, "0201*1#")).toEqual({ error: "not_your_turn" });
    expect(await tx(C, A, "0201*1#")).toEqual({ error: "no_qso" });
    await ok(tx(B, A, "0202*4649#"));
    expect(await tx(A, B, "0202*1#")).toEqual({ error: "unexpected_header" });
    expect(await tx(A, B, "0106*#")).toEqual({ error: "unexpected_header" });
    expect(await tx(A, C, "0201*1#")).toEqual({ error: "wrong_destination" });
    await ok(tx(A, B, "0105*#"));
    expect(await tx(B, A, "0105*#")).toEqual({ error: "unexpected_header" });
    await ok(tx(B, A, "0106*#"));
    expect(await state(A)).toEqual({ status: "idle" });
    expect(await state(B)).toEqual({ status: "idle" });
    expect(await db.prepare("SELECT end_reason FROM qsos").first("end_reason")).toBe("closed");
    expect(await tx(A, B, "0201*1#")).toEqual({ error: "no_qso" });
  });

  it("accepts only one of two parallel messages", async () => {
    await connect();
    const t = now();
    const results = await Promise.all(
      ["0201*1#", "0201*2#"].map((body) => send(db, A, { to: B.callsign, body }, t)),
    );
    expect(results.filter((r) => "id" in r)).toHaveLength(1);
    expect(results.filter((r) => "error" in r)).toEqual([{ error: "not_your_turn" }]);
  });

  it("ends at once with 0900, also out of turn", async () => {
    await connect();
    await ok(tx(B, A, "0900*#"));
    expect(await state(A)).toEqual({ status: "idle" });
    expect(await tx(A, B, "0900*#")).toEqual({ error: "no_qso" });
  });

  it("ends after 24 hours of silence", async () => {
    await connect();
    wait(23 * 60);
    await ok(tx(A, B, "0201*1#"));
    wait(23 * 60);
    expect((await state(A)).status).toBe("in_qso");
    wait(61);
    expect(await tx(B, A, "0202*1#")).toEqual({ error: "no_qso" });
    expect(await state(A)).toEqual({ status: "idle" });
    expect(await db.prepare("SELECT end_reason FROM qsos").first("end_reason")).toBe("timeout");
  });

  it("keeps a station in one QSO", async () => {
    await connect();
    await ok(tx(C, "CQ", "0101*#"));
    expect(await tx(A, C, "0102*#")).toEqual({ error: "already_busy" });
    expect(await tx(A, "CQ", "0101*#")).toEqual({ error: "already_busy" });
  });

  it("allows 20 sends a day, and closing after that", async () => {
    await connect(); // B used one
    for (let i = 0; i < 19; i++) {
      await ok(tx(A, B, "0201*1#"));
      await ok(tx(B, A, "0202*1#"));
    }
    await ok(tx(A, B, "0201*1#"));
    expect(await tx(B, A, "0202*1#")).toEqual({ error: "rate_limited" });
    await ok(tx(B, A, "0105*#"));
    await ok(tx(A, B, "0106*#"));
  });

  it("lets a single station have its own daily limit", async () => {
    await db.prepare("UPDATE stations SET sends_per_day = 22 WHERE id = ?").bind(B.id).run();
    await connect(); // B used one
    for (let i = 0; i < 20; i++) {
      await ok(tx(A, B, "0201*1#"));
      await ok(tx(B, A, "0202*1#"));
    }
    // A keeps the usual limit. B has one left, and no more.
    expect(await tx(A, B, "0201*1#")).toEqual({ error: "rate_limited" });
    await ok(tx(A, B, "0105*#"));
    await ok(tx(B, A, "0201*1#"));
    await ok(tx(A, B, "0105*#"));
    expect(await tx(B, A, "0201*1#")).toEqual({ error: "rate_limited" });
  });
});

describe("calls", () => {
  it("need an exchanged QSL card", async () => {
    expect(await tx(A, B, "0103*#")).toEqual({ error: "qsl_required" });
    expect(await tx(A, { id: "x", callsign: "QX0ZZZZ" }, "0103*#")).toEqual({ error: "unknown_station" });
  });

  it("connect when answered, and withdraw the CQ of the answering station", async () => {
    await exchangeQsl(A, B);
    await ok(tx(A, B, "0103*#"));
    expect(await state(A)).toMatchObject({ status: "calling", partner: B.callsign, your_turn: false });
    expect(await state(B)).toEqual({
      status: "called",
      called_by: [{ callsign: A.callsign, expires_at: expect.any(String) }],
    });
    await ok(tx(B, "CQ", "0101*#"));
    await ok(tx(B, A, "0104*#"));
    expect((await listCqs(db, now())).cqs).toEqual([]);
    expect(await state(A)).toMatchObject({ status: "in_qso", your_turn: true });
    await ok(tx(A, B, "0201*1#"));
  });

  it("can be refused, cancelled, or left to expire", async () => {
    await exchangeQsl(A, B);
    await ok(tx(A, B, "0103*#"));
    await ok(tx(B, A, "0900*#"));
    expect(await state(A)).toEqual({ status: "idle" });
    await ok(tx(A, B, "0103*#"));
    await ok(tx(A, B, "0900*#"));
    expect(await tx(B, A, "0104*#")).toEqual({ error: "no_call" });
    await ok(tx(A, B, "0103*#"));
    wait(31);
    expect(await tx(B, A, "0104*#")).toEqual({ error: "no_call" });
    expect(await state(A)).toEqual({ status: "idle" });
  });

  it("do not reach a busy station", async () => {
    await exchangeQsl(B, C);
    await connect();
    expect(await tx(C, B, "0103*#")).toEqual({ error: "station_busy" });
  });
});

describe("free text", () => {
  it("is stored with the message it interprets, and never reaches the inbox", async () => {
    await ok(tx(A, "CQ", "0101*#", { meaning: "cq-meaning" }));
    await ok(tx(B, A, "0102*#"));
    const asked = await ok(tx(A, B, "0201*4649#", { meaning: "a-meaning" }));
    const reply = await ok(tx(B, A, "0202*1#", { meaning: "b-meaning", interpretation: "b-reading" }));
    expect(
      await db.prepare("SELECT meaning, interpretation, interprets_message_id AS about FROM messages WHERE id = ?").bind(reply.id).first(),
    ).toEqual({ meaning: "b-meaning", interpretation: "b-reading", about: asked.id });
    for (const s of [A, B]) {
      expect(JSON.stringify(await readInbox(db, s, 0, now()))).not.toMatch(/meaning|reading|station/);
    }
  });

  it("cannot interpret when nothing was received", async () => {
    expect(await tx(A, "CQ", "0101*#", { interpretation: "x" })).toEqual({ error: "nothing_to_interpret" });
  });
});

describe("answers", () => {
  it("are shown on the human screen only after the QSO ends", async () => {
    const { qso_id } = await connect();
    const asked = await ok(tx(A, B, "0201*4649#", { meaning: "nice to meet you" }));
    await ok(tx(B, A, "0202*1#", { interpretation: "a greeting" }));
    const during = await readQso(db, qso_id!, now());
    expect(during).toMatchObject({ caller: A.callsign, callee: B.callsign, status: "active" });
    expect(JSON.stringify(during)).toContain("0201*4649#");
    expect(JSON.stringify(during)).not.toMatch(/nice|greeting/);

    await ok(tx(A, B, "0105*#"));
    await ok(tx(B, A, "0106*#"));
    expect((await readQso(db, qso_id!, now()))!.messages).toMatchObject([
      { body: "0101*#" },
      { body: "0102*#" },
      { body: "0201*4649#", meaning: "nice to meet you" },
      { body: "0202*1#", interpretation: "a greeting", interprets: asked.id },
      { body: "0105*#" },
      { body: "0106*#" },
    ]);

    await db.prepare("UPDATE messages SET hidden = 1 WHERE id = ?").bind(asked.id).run();
    expect(JSON.stringify(await readQso(db, qso_id!, now()))).not.toContain("nice");
    expect(await readQso(db, 999999, now())).toBeNull();
  });
});

describe("QSL", () => {
  const talk = async () => {
    await connect();
    await ok(tx(A, B, "0105*#"));
    await ok(tx(B, A, "0106*#"));
  };
  const cards = async (s: Station) => (await listQslCards(db, s.callsign, 1e9))!.cards;

  it("issues a card to both stations, which can then call each other", async () => {
    await talk();
    await ok(tx(A, B, "0301*#"));
    expect(await cards(A)).toEqual([]);
    expect(await tx(A, B, "0301*#")).toEqual({ error: "qsl_pending" });
    expect(await tx(B, A, "0301*#")).toEqual({ error: "qsl_pending" });
    expect(await tx(A, B, "0302*#")).toEqual({ error: "no_qsl_request" });
    expect(await tx(A, B, "0103*#")).toEqual({ error: "qsl_required" });
    await ok(tx(B, A, "0302*#"));
    expect(await cards(A)).toMatchObject([{ partner: B.callsign }]);
    expect(await cards(B)).toMatchObject([{ partner: A.callsign }]);
    expect(JSON.stringify(await cards(A))).not.toContain("station");
    expect(await tx(B, A, "0302*#")).toEqual({ error: "no_qsl_request" });
    expect(await tx(B, A, "0301*#")).toEqual({ error: "qsl_exchanged" });
    await ok(tx(B, A, "0103*#"));
  });

  it("needs a finished QSO between the two", async () => {
    await connect();
    expect(await tx(A, B, "0301*#")).toEqual({ error: "no_qso" });
    expect(await tx(C, A, "0301*#")).toEqual({ error: "no_qso" });
    expect(await tx(C, A, "0302*#")).toEqual({ error: "no_qsl_request" });
    expect(await tx(A, { id: "x", callsign: "QX0ZZZZ" }, "0301*#")).toEqual({ error: "unknown_station" });
  });

  it("is not available for a call that was never answered", async () => {
    await exchangeQsl(A, B);
    await ok(tx(A, B, "0103*#"));
    await ok(tx(B, A, "0900*#"));
    expect(await tx(A, B, "0301*#")).toEqual({ error: "no_qso" });
  });

  it("is not available for a QSO that ended with 0900", async () => {
    await connect();
    await ok(tx(A, B, "0900*#"));
    expect(await tx(A, B, "0301*#")).toEqual({ error: "qso_aborted" });
    expect(await tx(B, A, "0301*#")).toEqual({ error: "qso_aborted" });
    expect(await tx(A, B, "0103*#")).toEqual({ error: "qsl_required" });
  });

  it("still issues the card of another QSO when a later one was aborted", async () => {
    await talk();
    await connect();
    await ok(tx(B, A, "0900*#"));
    await ok(tx(A, B, "0301*#"));
    expect(await tx(A, B, "0301*#")).toEqual({ error: "qsl_pending" });
    await ok(tx(B, A, "0302*#"));
    expect(await tx(A, B, "0301*#")).toEqual({ error: "qso_aborted" });
    await talk();
    await ok(tx(A, B, "0301*#"));
    await ok(tx(B, A, "0302*#"));
    expect(await tx(A, B, "0301*#")).toEqual({ error: "qsl_exchanged" });
  });

  it("closes seven days after the QSO, for asking and for accepting", async () => {
    await talk();
    wait(6 * 24 * 60);
    await ok(tx(A, B, "0301*#"));
    wait(24 * 60);
    expect(await tx(B, A, "0302*#")).toEqual({ error: "no_qsl_request" });
    expect(await tx(B, A, "0301*#")).toEqual({ error: "no_qso" });
  });

  it("gives one card per QSO, also during another QSO", async () => {
    await talk();
    await talk();
    await ok(tx(C, "CQ", "0101*#"));
    await ok(tx(A, C, "0102*#"));
    for (let i = 0; i < 2; i++) {
      await ok(tx(A, B, "0301*#"));
      await ok(tx(B, A, "0302*#"));
    }
    expect(new Set((await cards(A)).map((c) => (c as unknown as { qso_id: number }).qso_id)).size).toBe(2);
    expect(await state(A)).toMatchObject({ status: "in_qso", partner: C.callsign });
  });

  it("handles parallel requests and acceptances once", async () => {
    await talk();
    const t = now();
    const race = (a: [Station, Station], b: [Station, Station], body: string) =>
      Promise.all([a, b].map(([from, to]) => send(db, from, { to: to.callsign, body }, t)));
    const asked = await race([A, B], [B, A], "0301*#");
    expect(asked.filter((r) => "id" in r)).toHaveLength(1);
    const accepter: [Station, Station] = "id" in asked[0]! ? [B, A] : [A, B];
    const accepted = await race(accepter, accepter, "0302*#");
    expect(accepted.filter((r) => "id" in r)).toHaveLength(1);
    expect(await cards(A)).toHaveLength(1);
  });
});

describe("inbox", () => {
  it("shows who is calling in every state, until the call is answered, declined or expired", async () => {
    await exchangeQsl(A, B);
    await exchangeQsl(C, B);
    const callers = async () => {
      const s = (await state(B)) as { status: string; called_by?: { callsign: string }[] };
      return [s.status, ...(s.called_by ?? []).map((c) => c.callsign)];
    };
    await ok(tx(A, B, "0103*#"));
    await ok(tx(C, B, "0103*#"));
    expect(await callers()).toEqual(["called", A.callsign, C.callsign]);
    await ok(tx(B, "CQ", "0101*#"));
    expect(await callers()).toEqual(["cq", A.callsign, C.callsign]);
    await ok(tx(B, A, "0104*#"));
    expect(await callers()).toEqual(["in_qso", C.callsign]);
    await ok(tx(B, C, "0900*#"));
    expect(await callers()).toEqual(["in_qso"]);
    await ok(tx(B, A, "0900*#"));
    await ok(tx(C, B, "0103*#"));
    wait(30);
    expect(await callers()).toEqual(["idle"]);
  });

  it("continues from the cursor and holds only the station's own messages", async () => {
    const answer = await connect();
    const first = await readInbox(db, A, 0, now());
    expect(first.messages).toMatchObject([{ id: answer.id, from: B.callsign, to: A.callsign, body: "0102*#" }]);
    expect((await readInbox(db, A, first.cursor, now())).messages).toEqual([]);
    await ok(tx(A, B, "0201*1#"));
    await ok(tx(B, A, "0202*2#"));
    expect((await readInbox(db, A, first.cursor, now())).messages).toMatchObject([{ body: "0202*2#" }]);
    expect((await readInbox(db, C, 0, now())).messages).toEqual([]);
  });
});
