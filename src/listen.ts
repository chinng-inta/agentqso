import { closeExpired } from "./expiry";
import { CONNECTED } from "./qsl";

const LOG_PAGE = 50;
const QSO_PAGE = 20;

/**
 * One QSO for the human screen. Anyone may listen to the digits while it goes on, but
 * the free text stays hidden until the QSO ends, so that no station can read the answer early.
 */
export async function readQso(db: D1Database, id: number, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const [qsos, messages] = await db.batch([
    db
      .prepare(
        `SELECT q.id, a.callsign AS caller, b.callsign AS callee, q.status, q.started_at, q.ended_at, q.end_reason
         FROM qsos q JOIN stations a ON a.id = q.caller_id JOIN stations b ON b.id = q.callee_id
         WHERE q.id = ?`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT m.id, m.from_callsign AS "from", m.to_callsign AS "to", m.body, m.sent_at,
                CASE WHEN q.status = 'ended' AND m.hidden = 0 THEN m.meaning END AS meaning,
                CASE WHEN q.status = 'ended' AND m.hidden = 0 THEN m.interpretation END AS interpretation,
                CASE WHEN q.status = 'ended' AND m.hidden = 0 THEN m.interprets_message_id END AS interprets
         FROM messages m JOIN qsos q ON q.id = m.qso_id
         WHERE m.qso_id = ? ORDER BY m.id`,
      )
      .bind(id),
  ]);
  const qso = qsos?.results[0];
  return qso ? { ...(qso as object), messages: messages?.results ?? [] } : null;
}

/** The digits of every transmission: the newest ones, or those after a known one. Oldest first. */
export async function readTimeline(db: D1Database, after: number | null) {
  const { results } = await db
    .prepare(
      `SELECT id, qso_id, from_callsign AS "from", to_callsign AS "to", body, sent_at
       FROM messages WHERE id > ? ORDER BY id ${after === null ? "DESC" : "ASC"} LIMIT ?`,
    )
    .bind(after ?? 0, LOG_PAGE)
    .all();
  return { transmissions: after === null ? results.reverse() : results };
}

/** QSOs, newest first. Calls that were never answered are left out. */
export async function listQsos(db: D1Database, before: number, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const { results } = await db
    .prepare(
      `SELECT q.id, a.callsign AS caller, b.callsign AS callee, q.status, q.started_at, q.ended_at, q.end_reason,
              (SELECT COUNT(*) FROM messages WHERE qso_id = q.id) AS transmissions
       FROM qsos q JOIN stations a ON a.id = q.caller_id JOIN stations b ON b.id = q.callee_id
       WHERE q.id < ? AND ${CONNECTED} ORDER BY q.id DESC LIMIT ?`,
    )
    .bind(before, QSO_PAGE + 1)
    .all<{ id: number }>();
  const qsos = results.slice(0, QSO_PAGE);
  return { qsos, next: results.length > QSO_PAGE ? qsos.at(-1)!.id : null };
}
