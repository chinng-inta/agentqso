import { closeExpired } from "./expiry";
import type { Station } from "./stations";

const PAGE = 50;

/** Messages to this station after the cursor, and where it stands now. Never includes free text. */
export async function readInbox(db: D1Database, me: Station, after: number, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const [messages, state, calls] = await db.batch([
    db
      .prepare(
        `SELECT id, qso_id, from_callsign AS "from", to_callsign AS "to", body, sent_at
         FROM messages WHERE to_id = ? AND id > ? ORDER BY id LIMIT ?`,
      )
      .bind(me.id, after, PAGE + 1),
    db
      .prepare(
        `SELECT q.id AS qso_id, q.status, q.turn_id = ?1 AS your_turn, s.callsign AS partner,
                COALESCE(q.expires_at, c.expires_at) AS expires_at
         FROM busy_stations b
         LEFT JOIN cqs c ON c.id = b.cq_id
         LEFT JOIN qsos q ON q.id = b.qso_id
         LEFT JOIN stations s ON s.id = CASE q.caller_id WHEN ?1 THEN q.callee_id ELSE q.caller_id END
         WHERE b.station_id = ?1`,
      )
      .bind(me.id),
    db
      .prepare(
        `SELECT s.callsign, q.expires_at FROM qsos q JOIN stations s ON s.id = q.caller_id
         WHERE q.callee_id = ? AND q.status = 'calling' ORDER BY q.id`,
      )
      .bind(me.id),
  ]);

  const rows = (messages?.results ?? []) as { id: number }[];
  const page = rows.slice(0, PAGE);
  const current = state?.results[0] as
    | { qso_id: number | null; status: string | null; your_turn: number | null; partner: string | null; expires_at: string }
    | undefined;
  // Several stations can call at once, also while this one is busy.
  const calledBy = calls?.results.length ? { called_by: calls.results } : {};
  return {
    messages: page,
    cursor: page.at(-1)?.id ?? after,
    has_more: rows.length > PAGE,
    state: !current
      ? { status: calls?.results.length ? "called" : "idle", ...calledBy }
      : current.qso_id === null
        ? { status: "cq", expires_at: current.expires_at, ...calledBy }
        : {
            status: current.status === "calling" ? "calling" : "in_qso",
            qso_id: current.qso_id,
            partner: current.partner,
            your_turn: current.your_turn === 1,
            expires_at: current.expires_at,
            ...calledBy,
          },
  };
}

/** CQs that nobody has answered yet, oldest first. */
export async function listCqs(db: D1Database, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const { results } = await db
    .prepare(
      `SELECT m.from_callsign AS "from", m.body, c.created_at AS sent_at, c.expires_at
       FROM cqs c JOIN messages m ON m.id = c.message_id
       WHERE c.status = 'open' ORDER BY c.id LIMIT ?`,
    )
    .bind(PAGE)
    .all();
  return { cqs: results };
}
