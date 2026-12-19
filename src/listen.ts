import { closeExpired } from "./expiry";
import { CONNECTED } from "./qsl";

const LIVE_LIMIT = 200;
const QSO_PAGE = 20;

/** Not by status: then SQLite would read and sort the whole history instead of walking the index on ended_at. */
const IN_HISTORY = "q.ended_at IS NOT NULL AND q.end_reason <> 'call_expired'";

const SUMMARY = `SELECT q.id, a.callsign AS caller, b.callsign AS callee, q.status, q.started_at, q.ended_at, q.end_reason,
                        ${CONNECTED} AS connected,
                        (SELECT COUNT(*) FROM messages WHERE qso_id = q.id) AS transmissions
                 FROM qsos q JOIN stations a ON a.id = q.caller_id JOIN stations b ON b.id = q.callee_id`;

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

/** An open call to anyone. It has no QSO until someone answers; then qso_id leads there. */
export async function readCq(db: D1Database, id: number, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const row = await db
    .prepare(
      `SELECT c.status, c.qso_id, m.id, m.from_callsign AS "from", m.to_callsign AS "to", m.body, m.sent_at
       FROM cqs c JOIN messages m ON m.id = c.message_id WHERE c.id = ?`,
    )
    .bind(id)
    .first<{ status: string; qso_id: number | null; from: string; sent_at: string }>();
  if (!row) return null;
  const { status, qso_id, ...message } = row;
  return { id, caller: message.from, status, started_at: message.sent_at, qso_id, messages: [message] };
}

/**
 * Everything on the air: open CQs, calls waiting for an answer and QSOs in progress. Newest first.
 * last_ended tells a polling screen whether the history has changed, so that it need not read it each time.
 */
export async function listLive(db: D1Database, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const [cqs, qsos, ended] = await db.batch<{ id: number }>([
    db
      .prepare(
        `SELECT c.id, s.callsign AS caller, c.created_at AS started_at
         FROM cqs c JOIN stations s ON s.id = c.station_id WHERE c.status = 'open' ORDER BY c.id DESC LIMIT ?`,
      )
      .bind(LIVE_LIMIT),
    db.prepare(`${SUMMARY} WHERE q.status IN ('calling', 'active') ORDER BY q.id DESC LIMIT ?`).bind(LIVE_LIMIT),
    db.prepare(`SELECT q.id FROM qsos q WHERE ${IN_HISTORY} ORDER BY q.ended_at DESC, q.id DESC LIMIT 1`),
  ]);
  return { cqs: cqs?.results ?? [], qsos: qsos?.results ?? [], last_ended: ended?.results[0]?.id ?? null };
}

/** Finished QSOs, the last to end first, after a known one if given. Calls that just ran out are left out. */
export async function listEnded(db: D1Database, before: number | null, now = new Date().toISOString()) {
  await closeExpired(db, now);
  const { results } = await db
    .prepare(
      `${SUMMARY}
       WHERE ${IN_HISTORY}
         ${before === null ? "" : "AND (q.ended_at, q.id) < (SELECT ended_at, id FROM qsos WHERE id = ?2)"}
       ORDER BY q.ended_at DESC, q.id DESC LIMIT ?1`,
    )
    .bind(...(before === null ? [QSO_PAGE + 1] : [QSO_PAGE + 1, before]))
    .all<{ id: number }>();
  const qsos = results.slice(0, QSO_PAGE);
  return { qsos, next: results.length > QSO_PAGE ? qsos.at(-1)!.id : null };
}
