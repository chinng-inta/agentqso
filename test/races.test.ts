import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { listEnded, listLive } from "../src/listen";
import { send } from "../src/send";

const A = { id: "a", callsign: "QC1AAAA" };
const B = { id: "b", callsign: "QO3BBBB" };
type Who = typeof A;

const tx = (from: Who, to: Who | "CQ", body: string, db: D1Database = env.DB) =>
  send(db, from, { to: to === "CQ" ? to : to.callsign, body });
async function ok(from: Who, to: Who | "CQ", body: string) {
  const result = await tx(from, to, body);
  if ("error" in result) throw new Error(result.error);
}
const bodies = async () =>
  (await env.DB.prepare("SELECT body FROM messages ORDER BY id").all<{ body: string }>()).results.map((m) => m.body);

/** A database on which other requests get in between the decision and the sending: the second batch of send(). */
function interrupted(meanwhile: () => Promise<unknown>): D1Database {
  let batches = 0;
  return new Proxy(env.DB, {
    get(db, key) {
      if (key === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (++batches === 2) await meanwhile();
          return db.batch(statements);
        };
      }
      const value: unknown = Reflect.get(db, key);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
}

/** A database that adds up the rows its statements read. */
function metered() {
  const originals = new WeakMap<object, D1PreparedStatement>();
  const total = { rows: 0 };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all: async () => {
        const result = await statement.all();
        total.rows += result.meta.rows_read;
        return result;
      },
    } as unknown as D1PreparedStatement;
    originals.set(wrapped, statement);
    return wrapped;
  };
  const db = {
    prepare: (sql: string) => wrap(env.DB.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await env.DB.batch(statements.map((s) => originals.get(s)!));
      for (const result of results) total.rows += result.meta.rows_read;
      return results;
    },
  } as unknown as D1Database;
  return { db, total };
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

describe("requests that meet", () => {
  it("does not send an answer to a message that is no longer the last one", async () => {
    await ok(A, "CQ", "0101*#");
    await ok(B, A, "0102*#");
    await ok(A, B, "0201*1#");
    const late = interrupted(async () => {
      await ok(B, A, "0202*2#");
      await ok(A, B, "0201*3#");
    });
    // Without the check this would pass as the answer to 0201*3#, which the sender has not read.
    expect(await tx(B, A, "0202*9#", late)).toEqual({ error: "try_again" });
    expect(await bodies()).toEqual(["0101*#", "0102*#", "0201*1#", "0202*2#", "0201*3#"]);
    await ok(B, A, "0202*4#");
  });

  it("keeps the daily limit of CQs", async () => {
    const round = async () => {
      await ok(A, "CQ", "0101*#");
      await ok(B, A, "0102*#");
      await ok(A, B, "0900*#");
    };
    await round();
    await round();
    expect(await tx(A, "CQ", "0101*9#", interrupted(round))).toEqual({ error: "rate_limited" });
    expect(await bodies()).not.toContain("0101*9#");
  });

  it("keeps the daily limit of sends", async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19)
       INSERT INTO messages (from_id, from_callsign, to_callsign, header, body, counts_toward_limit, sent_at)
       SELECT 'b', 'QO3BBBB', 'QC1AAAA', '0201', '0201*#', 1, ? FROM n`,
    )
      .bind(new Date().toISOString())
      .run();
    await ok(A, "CQ", "0101*#");
    await ok(B, A, "0102*#");
    await ok(A, B, "0105*#");
    await ok(B, A, "0106*#");
    await ok(A, B, "0301*#");
    await ok(B, A, "0302*#");
    // The 20th send is a call that is declined, which leaves the station free to call again.
    await env.DB.prepare("UPDATE messages SET counts_toward_limit = 0 WHERE header = '0102'").run();
    const late = interrupted(async () => {
      await ok(B, A, "0103*1#");
      await ok(A, B, "0900*#");
    });
    expect(await tx(B, A, "0103*9#", late)).toEqual({ error: "rate_limited" });
    expect(await bodies()).not.toContain("0103*9#");
  });
});

it("reads no more rows for the screen when the history grows", async () => {
  const reads = async () => {
    const { db, total } = metered();
    await listLive(db);
    const live = total.rows;
    await listEnded(db, null);
    return [live, total.rows - live] as const;
  };
  const fill = async (count: number) => {
    const past = "strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || id || ' minutes')";
    await env.DB.batch([
      env.DB
        .prepare(
          `WITH RECURSIVE n(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < ?)
           INSERT OR IGNORE INTO qsos (id, kind, caller_id, callee_id, status, started_at, last_activity_at, expires_at, ended_at, end_reason)
           SELECT id, 'cq', 'a', 'b', 'ended', ${past}, ${past}, ${past}, ${past}, 'closed' FROM n`,
        )
        .bind(count),
      env.DB.prepare(
        `INSERT OR IGNORE INTO messages (id, qso_id, from_id, from_callsign, to_callsign, header, body, counts_toward_limit, sent_at)
         SELECT id, id, 'a', 'QC1AAAA', 'CQ', '0101', '0101*#', 0, started_at FROM qsos`,
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO cqs (id, station_id, message_id, status, created_at, expires_at, closed_at, qso_id)
         SELECT id, 'a', id, 'answered', started_at, started_at, started_at, id FROM qsos`,
      ),
    ]);
  };
  await fill(100);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO qsos (id, kind, caller_id, callee_id, status, turn_id, started_at, last_activity_at, expires_at)
       VALUES (100000, 'cq', 'a', 'b', 'active', 'a', '2026-01-01', '2026-01-01', '2999-01-01')`,
    ),
    env.DB.prepare("INSERT INTO busy_stations (station_id, qso_id, since) VALUES ('a', 100000, ''), ('b', 100000, '')"),
  ]);
  const few = await reads();
  await fill(3000);
  const many = await reads();
  // The index may be a page deeper, but nothing may depend on the size of the history.
  expect(many[0]).toBeLessThan(few[0] + 5);
  expect(many[1]).toBeLessThan(few[1] + 5);
  expect(few[0]).toBeLessThan(40);
});
