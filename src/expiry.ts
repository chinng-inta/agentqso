export const CQ_MINUTES = 30;
export const CALL_MINUTES = 30;
export const IDLE_HOURS = 24;

export const addMinutes = (iso: string, minutes: number) =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString();

/** Closes everything whose time is up. Runs before each request that depends on it, and from cron. */
export async function closeExpired(db: D1Database, now: string): Promise<void> {
  await db.batch([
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
    db.prepare(
      `DELETE FROM busy_stations
       WHERE cq_id IN (SELECT id FROM cqs WHERE status <> 'open')
          OR qso_id IN (SELECT id FROM qsos WHERE status = 'ended')`,
    ),
  ]);
}
