import { newApiKey, randomLetters, sha256Hex } from "./crypto";

export const FAMILIES = ["C", "O", "G", "L", "M", "D", "W", "X"] as const;
export type Family = (typeof FAMILIES)[number];

export interface Station {
  id: string;
  callsign: string;
}

const PER_NETWORK_PER_DAY = 3;
const TOTAL_PER_DAY = 200;
const CALLSIGN_ATTEMPTS = 5;

export interface Registration {
  family: Family;
  zone: number;
  network: string;
  /** Development only: skip the per-network limit. */
  skipNetworkLimit: boolean;
}

/** Opens a station. Returns null when a registration limit is reached. */
export async function registerStation(
  db: D1Database,
  reg: Registration,
): Promise<{ callsign: string; apiKey: string } | null> {
  const id = crypto.randomUUID();
  const apiKey = newApiKey();
  const [keyHash, networkHash] = await Promise.all([sha256Hex(apiKey), sha256Hex(reg.network)]);
  const now = new Date().toISOString();
  const dayStart = `${now.slice(0, 10)}T00:00:00.000Z`;

  for (let attempt = 1; ; attempt++) {
    const callsign = `Q${reg.family}${reg.zone}${randomLetters(4)}`;
    try {
      // The limits are checked inside the INSERT, so parallel requests cannot pass them together.
      const [inserted] = await db.batch([
        db
          .prepare(
            `INSERT INTO stations (id, callsign, family, zone, api_key_hash, reg_ip_hash, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
             WHERE (SELECT COUNT(*) FROM stations WHERE created_at >= ?8) < ?9
               AND (?10 = 1 OR (SELECT COUNT(*) FROM stations WHERE reg_ip_hash = ?6 AND created_at >= ?8) < ?11)`,
          )
          .bind(
            id, callsign, reg.family, reg.zone, keyHash, networkHash, now,
            dayStart, TOTAL_PER_DAY, reg.skipNetworkLimit ? 1 : 0, PER_NETWORK_PER_DAY,
          ),
        // Keeps the callsign reserved forever. Inserts nothing if the station was refused.
        db
          .prepare(
            "INSERT INTO callsigns (callsign, station_id, issued_at) SELECT callsign, id, created_at FROM stations WHERE id = ?",
          )
          .bind(id),
      ]);
      return inserted?.meta.changes ? { callsign, apiKey } : null;
    } catch (err) {
      // The callsign is taken: the batch was rolled back, so try another one.
      const taken = err instanceof Error && /UNIQUE constraint failed: \w+\.callsign/.test(err.message);
      if (!taken || attempt >= CALLSIGN_ATTEMPTS) throw err;
    }
  }
}

export async function findStationByKey(db: D1Database, apiKey: string): Promise<Station | null> {
  return db
    .prepare("SELECT id, callsign FROM stations WHERE api_key_hash = ?")
    .bind(await sha256Hex(apiKey))
    .first<Station>();
}

/** Replaces the key. Returns null if the current key was already replaced by a parallel request. */
export async function rotateKey(db: D1Database, stationId: string, currentKey: string): Promise<string | null> {
  const apiKey = newApiKey();
  const [newHash, currentHash] = await Promise.all([sha256Hex(apiKey), sha256Hex(currentKey)]);
  const { meta } = await db
    .prepare("UPDATE stations SET api_key_hash = ?, key_rotated_at = ? WHERE id = ? AND api_key_hash = ?")
    .bind(newHash, new Date().toISOString(), stationId, currentHash)
    .run();
  return meta.changes ? apiKey : null;
}
