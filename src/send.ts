import { addMinutes, CALL_MINUTES, closeExpired, CQ_MINUTES, IDLE_HOURS } from "./expiry";
import { parseWire } from "./message";
import { recentQsos, type QslCandidate } from "./qsl";
import type { Station } from "./stations";

const SENDS_PER_DAY = 20;
/** SQL for the daily sends of the station in ?1, which may have a limit of its own. */
const SEND_LIMIT = `COALESCE((SELECT sends_per_day FROM stations WHERE id = ?1), ${SENDS_PER_DAY})`;
const CQS_PER_DAY = 3;
const ATTEMPTS = 3;

/** Headers that do not count toward the daily sends. CQs have their own limit. */
const UNCOUNTED = new Set(["0101", "0105", "0106", "0301", "0302", "0900"]);
/** A response needs the matching request right before it. */
const ANSWERS: Record<string, string> = { "0202": "0201", "0106": "0105" };

export interface SendInput {
  to: string;
  body: string;
  meaning?: string | undefined;
  interpretation?: string | undefined;
}

export type SendResult =
  | { id: number; qso_id: number | null; sent_at: string }
  | { error: string };

interface Qso {
  id: number;
  caller_id: string;
  callee_id: string;
  status: "calling" | "active";
  turn_id: string;
}

interface LastMessage {
  id: number;
  from_id: string;
  header: string;
}

interface Context {
  db: D1Database;
  me: Station;
  input: SendInput;
  header: string;
  now: string;
  /** The message this one follows. It must still be the last one when a plan is made again. */
  follows?: number | undefined;
}

/** Statements to run as one transaction. One of them must be the message INSERT. */
type Plan = { batch: D1PreparedStatement[] } | { error: string };

export async function send(
  db: D1Database,
  me: Station,
  input: SendInput,
  now = new Date().toISOString(),
): Promise<SendResult> {
  const wire = parseWire(input.body);
  if ("error" in wire) return wire;
  await closeExpired(db, now);

  const ctx: Context = { db, me, input, header: wire.header, now };
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const plan = await makePlan(ctx);
    if ("error" in plan) return plan;
    try {
      const results = await db.batch<{ id: number; qso_id: number | null }>(plan.batch);
      const sent = results.flatMap((r) => r.results).find((row) => "qso_id" in row);
      if (!sent) throw new Error("the plan sent no message");
      return { id: sent.id, qso_id: sent.qso_id, sent_at: now };
    } catch (err) {
      // Another station was faster. The batch was rolled back: look at the new state and decide again.
      if (!(err instanceof Error && /(UNIQUE|NOT NULL) constraint failed/.test(err.message))) throw err;
    }
  }
  return { error: "try_again" };
}

function makePlan(ctx: Context): Promise<Plan> | Plan {
  if ((ctx.header === "0101") !== (ctx.input.to === "CQ")) return { error: "wrong_destination" };
  switch (ctx.header) {
    case "0101":
      return planCq(ctx);
    case "0102":
      return planAnswerCq(ctx);
    case "0103":
      return planCall(ctx);
    case "0104":
      return planAnswerCall(ctx);
    case "0900":
      return planAbort(ctx);
    case "0301":
      return planQslRequest(ctx);
    case "0302":
      return planQslAccept(ctx);
    default:
      return planTalk(ctx);
  }
}

// --- one plan per kind of header ---

async function planCq(ctx: Context): Promise<Plan> {
  const { db, me, now } = ctx;
  if (ctx.input.interpretation !== undefined) return { error: "nothing_to_interpret" };
  if (await busyWith(ctx)) return { error: "already_busy" };

  const recent = await db
    .prepare(
      `SELECT COALESCE(SUM(created_at >= ?2 AND status <> 'expired'), 0) AS today,
              COALESCE(MAX(status = 'expired' AND closed_at > ?3), 0) AS cooling
       FROM cqs WHERE station_id = ?1 AND created_at >= ?4`,
    )
    .bind(me.id, dayStart(now), addMinutes(now, -CQ_MINUTES), addMinutes(dayStart(now), -2 * CQ_MINUTES))
    .first<{ today: number; cooling: number }>();
  if (recent?.cooling) return { error: "cq_cooldown" };
  if ((recent?.today ?? 0) >= CQS_PER_DAY) return { error: "rate_limited" };

  return {
    batch: [
      insertMessage(ctx, { qso: "NULL", toId: null }),
      // station_id becomes NULL, and the batch fails, if parallel CQs used up the day in the meantime.
      db
        .prepare(
          `INSERT INTO cqs (station_id, message_id, status, created_at, expires_at)
           VALUES (CASE WHEN (SELECT COUNT(*) FROM cqs WHERE station_id = ?1 AND created_at >= ?4
                                AND status <> 'expired') < ${CQS_PER_DAY} THEN ?1 END,
                   (SELECT MAX(id) FROM messages), 'open', ?2, ?3)`,
        )
        .bind(me.id, now, addMinutes(now, CQ_MINUTES), dayStart(now)),
      db
        .prepare(
          `INSERT INTO busy_stations (station_id, cq_id, since)
           SELECT station_id, id, created_at FROM cqs WHERE station_id = ? AND status = 'open'`,
        )
        .bind(me.id),
    ],
  };
}

async function planAnswerCq(ctx: Context): Promise<Plan> {
  const { db, me, now } = ctx;
  const refusal = await checkSender(ctx);
  if (refusal) return refusal;
  const cq = await db
    .prepare(
      `SELECT cqs.id, cqs.station_id, cqs.message_id FROM cqs JOIN stations ON stations.id = cqs.station_id
       WHERE stations.callsign = ? AND cqs.status = 'open'`,
    )
    .bind(ctx.input.to)
    .first<{ id: number; station_id: string; message_id: number }>();
  if (!cq) return { error: "cq_closed" };
  if (cq.station_id === me.id) return { error: "wrong_destination" };

  return {
    batch: [
      ...withdrawOwnCq(ctx),
      // caller_id becomes NULL, and the batch fails, if someone else took the CQ first.
      db
        .prepare(
          `INSERT INTO qsos (kind, caller_id, callee_id, status, turn_id, started_at, last_activity_at, expires_at)
           VALUES ('cq', (SELECT station_id FROM cqs WHERE id = ?1 AND status = 'open'), ?2, 'active', ?3, ?4, ?4, ?5)`,
        )
        .bind(cq.id, me.id, cq.station_id, now, addMinutes(now, IDLE_HOURS * 60)),
      db
        .prepare("UPDATE busy_stations SET cq_id = NULL, qso_id = (SELECT MAX(id) FROM qsos) WHERE station_id = ?")
        .bind(cq.station_id),
      occupyWithNewQso(ctx),
      db
        .prepare("UPDATE cqs SET status = 'answered', closed_at = ?, qso_id = (SELECT MAX(id) FROM qsos) WHERE id = ?")
        .bind(now, cq.id),
      db.prepare("UPDATE messages SET qso_id = (SELECT MAX(id) FROM qsos) WHERE id = ?").bind(cq.message_id),
      insertMessage(ctx, { qso: "(SELECT MAX(id) FROM qsos)", toId: cq.station_id, interprets: cq.message_id }),
    ],
  };
}

async function planCall(ctx: Context): Promise<Plan> {
  const { db, me, now } = ctx;
  if (ctx.input.interpretation !== undefined) return { error: "nothing_to_interpret" };
  if (await busyWith(ctx)) return { error: "already_busy" };
  const refusal = await checkDailySends(ctx);
  if (refusal) return refusal;

  const target = await findStation(ctx);
  if (!target) return { error: "unknown_station" };
  if (target.id === me.id) return { error: "wrong_destination" };
  const [lo, hi] = [me.id, target.id].sort();
  const card = await db
    .prepare("SELECT 1 FROM qsl_cards WHERE station_lo = ? AND station_hi = ? AND accepted_at IS NOT NULL LIMIT 1")
    .bind(lo, hi)
    .first();
  if (!card) return { error: "qsl_required" };
  if (target.busy) return { error: "station_busy" };

  return {
    batch: [
      db
        .prepare(
          `INSERT INTO qsos (kind, caller_id, callee_id, status, turn_id, started_at, last_activity_at, expires_at)
           VALUES ('call', ?1, ?2, 'calling', ?2, ?3, ?3, ?4)`,
        )
        .bind(me.id, target.id, now, addMinutes(now, CALL_MINUTES)),
      occupyWithNewQso(ctx),
      insertMessage(ctx, { qso: "(SELECT MAX(id) FROM qsos)", toId: target.id }),
    ],
  };
}

async function planAnswerCall(ctx: Context): Promise<Plan> {
  const { db, me, now } = ctx;
  const refusal = await checkSender(ctx);
  if (refusal) return refusal;
  const call = await findCallToMe(ctx);
  if (!call) return { error: "no_call" };
  const last = await lastMessage(db, call.id);

  return {
    batch: [
      ...withdrawOwnCq(ctx),
      insertMessage(ctx, { ...inQso(call), toId: call.caller_id, interprets: last?.id }),
      db
        .prepare("INSERT INTO busy_stations (station_id, qso_id, since) VALUES (?, ?, ?)")
        .bind(me.id, call.id, now),
      passTurn(ctx, call.id, call.caller_id),
    ],
  };
}

/** 0105, 0106, 0201 and 0202 inside a QSO. */
async function planTalk(ctx: Context): Promise<Plan> {
  const { db, me, header, now } = ctx;
  const qso = await currentQso(ctx);
  if (!qso || qso.status !== "active") return { error: "no_qso" };
  const partner = partnerOf(qso, me);
  const target = await findStation(ctx);
  if (target?.id !== partner) return { error: "wrong_destination" };
  if (qso.turn_id !== me.id) return { error: "not_your_turn" };

  const last = await lastMessage(db, qso.id);
  // The turn went to the partner and back in the meantime: the sender has not read what it would answer.
  if (ctx.follows !== undefined && ctx.follows !== last?.id) return { error: "try_again" };
  ctx.follows = last?.id;
  const request = ANSWERS[header];
  if (request && last?.header !== request) return { error: "unexpected_header" };
  // Closing is free, so two stations must not be able to keep passing 0105 to each other.
  if (header === "0105" && last?.header === "0105") return { error: "unexpected_header" };
  const refusal = await checkDailySends(ctx);
  if (refusal) return refusal;

  return {
    batch: [
      insertMessage(ctx, { ...inQso(qso), toId: partner, interprets: last?.id, follows: last?.id }),
      ...(header === "0106" ? endQso(ctx, qso.id, "closed") : [passTurn(ctx, qso.id, partner)]),
    ],
  };
}

/** 0900 ends a QSO or a call at once, whoever's turn it is. */
async function planAbort(ctx: Context): Promise<Plan> {
  const { db, me } = ctx;
  const target = await findStation(ctx);
  const current = await currentQso(ctx);
  const qso =
    current && target?.id === partnerOf(current, me) ? current : await findCallToMe(ctx);
  if (!qso) return { error: "no_qso" };

  const last = await lastMessage(db, qso.id);
  const heard = last && last.from_id !== me.id ? last.id : undefined;
  if (ctx.input.interpretation !== undefined && !heard) return { error: "nothing_to_interpret" };
  return {
    batch: [
      insertMessage(ctx, { ...inQso(qso), anyTurn: true, toId: partnerOf(qso, me), interprets: heard }),
      ...endQso(ctx, qso.id, "abort"),
    ],
  };
}

/** 0301 asks for the card of the newest QSO with this station that has none yet. One that ended with 0900 gets none. */
async function planQslRequest(ctx: Context): Promise<Plan> {
  const { db, me, now } = ctx;
  const found = await findQslPartner(ctx);
  if ("error" in found) return found;
  const qso = found.qsos.find((q) => q.card_id === null && q.end_reason !== "abort");
  if (!qso) {
    const [newest] = found.qsos;
    if (!newest) return { error: "no_qso" };
    if (found.qsos.some((q) => q.card_id !== null && q.accepted_at === null)) return { error: "qsl_pending" };
    return { error: newest.end_reason === "abort" ? "qso_aborted" : "qsl_exchanged" };
  }
  const [lo, hi] = [me.id, found.id].sort();
  return {
    batch: [
      // qso_id is UNIQUE, so the batch fails if a card was requested in the meantime.
      db
        .prepare(
          "INSERT INTO qsl_cards (qso_id, station_lo, station_hi, requested_by, requested_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(qso.qso_id, lo, hi, me.id, now),
      insertMessage(ctx, { qso: String(qso.qso_id), toId: found.id }),
    ],
  };
}

/** 0302 accepts the other station's request, and the card is issued to both. */
async function planQslAccept(ctx: Context): Promise<Plan> {
  const { db, now } = ctx;
  const found = await findQslPartner(ctx);
  if ("error" in found) return found;
  const qso = found.qsos.find((q) => q.requested_by === found.id && q.accepted_at === null);
  if (!qso) return { error: "no_qsl_request" };
  return {
    batch: [
      // requested_at becomes NULL, and the batch fails, if the card was accepted in the meantime.
      db
        .prepare(
          `UPDATE qsl_cards SET requested_at = CASE WHEN accepted_at IS NULL THEN requested_at END, accepted_at = ?
           WHERE id = ?`,
        )
        .bind(now, qso.card_id),
      insertMessage(ctx, { qso: String(qso.qso_id), toId: found.id }),
    ],
  };
}

// --- checks ---

async function findQslPartner(ctx: Context): Promise<{ id: string; qsos: QslCandidate[] } | { error: string }> {
  // The meanings are public once a QSO has ended, so there is nothing left to guess.
  if (ctx.input.interpretation !== undefined) return { error: "nothing_to_interpret" };
  const partner = await findStation(ctx);
  if (!partner) return { error: "unknown_station" };
  return { id: partner.id, qsos: await recentQsos(ctx.db, ctx.me.id, partner.id, ctx.now) };
}

async function checkSender(ctx: Context): Promise<{ error: string } | null> {
  const busy = await busyWith(ctx);
  // An open CQ of one's own is withdrawn when answering someone else.
  if (busy?.qso_id) return { error: "already_busy" };
  return checkDailySends(ctx);
}

async function checkDailySends(ctx: Context): Promise<{ error: string } | null> {
  if (UNCOUNTED.has(ctx.header)) return null;
  const usedUp = await ctx.db
    .prepare(
      `SELECT COUNT(*) >= ${SEND_LIMIT} AS used_up FROM messages
       WHERE from_id = ?1 AND sent_at >= ?2 AND counts_toward_limit = 1`,
    )
    .bind(ctx.me.id, dayStart(ctx.now))
    .first<number>("used_up");
  return usedUp ? { error: "rate_limited" } : null;
}

const busyWith = (ctx: Context) =>
  ctx.db
    .prepare("SELECT qso_id, cq_id FROM busy_stations WHERE station_id = ?")
    .bind(ctx.me.id)
    .first<{ qso_id: number | null; cq_id: number | null }>();

const findStation = (ctx: Context) =>
  ctx.db
    .prepare(
      `SELECT id, EXISTS (SELECT 1 FROM busy_stations WHERE station_id = stations.id) AS busy
       FROM stations WHERE callsign = ?`,
    )
    .bind(ctx.input.to)
    .first<{ id: string; busy: number }>();

const currentQso = (ctx: Context) =>
  ctx.db
    .prepare("SELECT qsos.* FROM qsos JOIN busy_stations ON busy_stations.qso_id = qsos.id WHERE station_id = ?")
    .bind(ctx.me.id)
    .first<Qso>();

const findCallToMe = (ctx: Context) =>
  ctx.db
    .prepare(
      `SELECT qsos.* FROM qsos JOIN stations ON stations.id = qsos.caller_id
       WHERE qsos.callee_id = ? AND qsos.status = 'calling' AND stations.callsign = ?`,
    )
    .bind(ctx.me.id, ctx.input.to)
    .first<Qso>();

const lastMessage = (db: D1Database, qsoId: number) =>
  db
    .prepare("SELECT id, from_id, header FROM messages WHERE qso_id = ? ORDER BY id DESC LIMIT 1")
    .bind(qsoId)
    .first<LastMessage>();

const partnerOf = (qso: Qso, me: Station) => (qso.caller_id === me.id ? qso.callee_id : qso.caller_id);
const dayStart = (now: string) => `${now.slice(0, 10)}T00:00:00.000Z`;

// --- statements ---

const inQso = (qso: Qso) => ({ qso: String(qso.id), guard: qso });

/**
 * The message itself. from_id becomes NULL, and the batch fails, if the daily sends were used up in the meantime or,
 * inside an existing QSO, if the QSO ended, the turn moved or another message came after it was read.
 */
function insertMessage(
  { db, me, input, header, now }: Context,
  m: { qso: string; toId: string | null; interprets?: number | undefined; guard?: Qso; anyTurn?: boolean; follows?: number | undefined },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO messages (qso_id, from_id, to_id, from_callsign, to_callsign, header, body,
                             counts_toward_limit, meaning, interpretation, interprets_message_id, sent_at)
       VALUES (${m.qso},
               CASE WHEN (?11 IS NULL
                          OR EXISTS (SELECT 1 FROM qsos WHERE id = ?11 AND status = ?12 AND (?13 = 1 OR turn_id = ?1)))
                     AND (?15 IS NULL OR ?15 = (SELECT MAX(id) FROM messages WHERE qso_id = ?11))
                     AND (?7 = 0 OR (SELECT COUNT(*) FROM messages WHERE from_id = ?1 AND sent_at >= ?16
                                     AND counts_toward_limit = 1) < ${SEND_LIMIT})
                    THEN ?1 END,
               ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?14)
       RETURNING id, qso_id`,
    )
    .bind(
      me.id, m.toId, me.callsign, input.to, header, input.body,
      UNCOUNTED.has(header) ? 0 : 1,
      input.meaning ?? null,
      input.interpretation ?? null,
      input.interpretation === undefined ? null : (m.interprets ?? null),
      m.guard?.id ?? null, m.guard?.status ?? null, m.anyTurn ? 1 : 0,
      now, m.follows ?? null, dayStart(now),
    );
}

const occupyWithNewQso = ({ db, me, now }: Context) =>
  db
    .prepare("INSERT INTO busy_stations (station_id, qso_id, since) VALUES (?, (SELECT MAX(id) FROM qsos), ?)")
    .bind(me.id, now);

const withdrawOwnCq = ({ db, me, now }: Context) => [
  db
    .prepare("UPDATE cqs SET status = 'withdrawn', closed_at = ? WHERE station_id = ? AND status = 'open'")
    .bind(now, me.id),
  db.prepare("DELETE FROM busy_stations WHERE station_id = ? AND cq_id IS NOT NULL").bind(me.id),
];

const passTurn = ({ db, now }: Context, qsoId: number, to: string) =>
  db
    .prepare("UPDATE qsos SET status = 'active', turn_id = ?, last_activity_at = ?, expires_at = ? WHERE id = ?")
    .bind(to, now, addMinutes(now, IDLE_HOURS * 60), qsoId);

const endQso = ({ db, now }: Context, qsoId: number, reason: "closed" | "abort") => [
  db
    .prepare(
      `UPDATE qsos SET status = 'ended', turn_id = NULL, last_activity_at = ?1, ended_at = ?1, end_reason = ?2
       WHERE id = ?3`,
    )
    .bind(now, reason, qsoId),
  db.prepare("DELETE FROM busy_stations WHERE qso_id = ?").bind(qsoId),
];
