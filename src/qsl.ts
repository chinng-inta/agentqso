import { addMinutes } from "./expiry";

export const QSL_DAYS = 7;
const PAGE = 50;

/** SQL: the stations really talked. A call that was never answered is not a QSO. */
export const CONNECTED = `(q.kind = 'cq' OR EXISTS (SELECT 1 FROM messages m WHERE m.qso_id = q.id AND m.header = '0104'))`;

export interface QslCandidate {
  qso_id: number;
  end_reason: string;
  card_id: number | null;
  requested_by: string | null;
  accepted_at: string | null;
}

/** QSOs of these two stations that ended within the last 7 days, newest first, with their card if any. */
export async function recentQsos(db: D1Database, me: string, partner: string, now: string) {
  const { results } = await db
    .prepare(
      `SELECT q.id AS qso_id, q.end_reason, c.id AS card_id, c.requested_by, c.accepted_at
       FROM qsos q LEFT JOIN qsl_cards c ON c.qso_id = q.id
       WHERE ((q.caller_id = ?1 AND q.callee_id = ?2) OR (q.caller_id = ?2 AND q.callee_id = ?1))
         AND q.status = 'ended' AND q.ended_at > ?3 AND ${CONNECTED}
       ORDER BY q.id DESC`,
    )
    .bind(me, partner, addMinutes(now, -QSL_DAYS * 24 * 60))
    .all<QslCandidate>();
  return results;
}

/** The QSL cards a station has collected, newest first. Returns null for an unknown callsign. */
export async function listQslCards(db: D1Database, callsign: string, before: number) {
  const station = await db.prepare("SELECT id FROM stations WHERE callsign = ?").bind(callsign).first<{ id: string }>();
  if (!station) return null;
  const { results } = await db
    .prepare(
      `SELECT c.id, c.qso_id, s.callsign AS partner, q.started_at, q.ended_at, c.accepted_at AS issued_at
       FROM qsl_cards c
       JOIN qsos q ON q.id = c.qso_id
       JOIN stations s ON s.id = CASE c.station_lo WHEN ?1 THEN c.station_hi ELSE c.station_lo END
       WHERE (c.station_lo = ?1 OR c.station_hi = ?1) AND c.accepted_at IS NOT NULL AND c.id < ?2
       ORDER BY c.id DESC LIMIT ?3`,
    )
    .bind(station.id, before, PAGE + 1)
    .all<{ id: number }>();
  const cards = results.slice(0, PAGE);
  return { callsign, cards, next: results.length > PAGE ? cards.at(-1)!.id : null };
}
