export const CQ_MINUTES = 30;
export const CALL_MINUTES = 30;
export const IDLE_HOURS = 24;

export const addMinutes = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();

/**
 * Closes everything whose time is up. Runs before each request that depends on it, and from cron.
 * It runs on every poll, so each statement must find the few expired rows by index, whatever the history holds.
 */
export async function closeExpired(db: D1Database, now: string): Promise<void> {
  await db.batch([
    db
      .prepare(
        `DELETE FROM busy_stations WHERE cq_id IS NOT NULL
           AND station_id IN (SELECT station_id FROM cqs WHERE status = 'open' AND expires_at <= ?)`,
      )
      .bind(now),
    db
      .prepare(
        `DELETE FROM busy_stations WHERE (station_id, qso_id) IN (
           SELECT caller_id, id FROM qsos WHERE status IN ('calling', 'active') AND expires_at <= ?1
           UNION ALL
           SELECT callee_id, id FROM qsos WHERE status IN ('calling', 'active') AND expires_at <= ?1)`,
      )
      .bind(now),
    db
      .prepare("UPDATE cqs SET status = 'expired', closed_at = expires_at WHERE status = 'open' AND expires_at <= ?")
      .bind(now),
    db
      .prepare(
        `UPDATE qsos SET status = 'ended', turn_id = NULL, ended_at = expires_at,
                end_reason = CASE status WHEN 'calling' THEN 'call_expired' ELSE 'timeout' END
         WHERE status IN ('calling', 'active') AND expires_at <= ?`,
      )
      .bind(now),
  ]);
}
