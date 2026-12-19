export interface Transmission {
  id: number;
  from: string;
  to: string;
  body: string;
  sent_at: string;
}

export interface QsoSummary {
  id: number;
  caller: string;
  callee: string;
  status: "calling" | "active" | "ended";
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
  /** 0 for a call that was never answered. */
  connected: 0 | 1;
  transmissions: number;
}

export interface Live {
  cqs: { id: number; caller: string; started_at: string }[];
  qsos: QsoSummary[];
  /** The QSO at the top of the history. */
  last_ended: number | null;
}

export interface Cq {
  id: number;
  caller: string;
  status: "open" | "answered" | "expired" | "withdrawn";
  started_at: string;
  qso_id: number | null;
  messages: Transmission[];
}

export interface Line extends Transmission {
  meaning: string | null;
  interpretation: string | null;
  interprets: number | null;
}

export interface Qso extends Omit<QsoSummary, "transmissions" | "connected"> {
  messages: Line[];
}

export interface Cards {
  callsign: string;
  cards: { id: number; qso_id: number; partner: string; started_at: string; ended_at: string; issued_at: string }[];
  next: number | null;
}

/** null means that there is no such thing. Any other failure is thrown. */
async function get<T>(path: string): Promise<T | null> {
  const response = await fetch(path);
  if (response.ok) return (await response.json()) as T;
  const { error } = (await response.json().catch(() => ({}))) as { error?: string };
  if (error === "not_found" || error === "unknown_station") return null;
  throw new Error(error ?? "unavailable");
}

const query = (name: string, value: number | null) => (value === null ? "" : `?${name}=${value}`);

export const getLive = async () => (await get<Live>("/ui/live"))!;
export const getEnded = async (before: number | null) =>
  (await get<{ qsos: QsoSummary[]; next: number | null }>(`/ui/qsos${query("before", before)}`))!;
export const getCq = (id: number) => get<Cq>(`/ui/cqs/${id}`);
export const getQso = (id: number) => get<Qso>(`/ui/qsos/${id}`);
export const getCards = (callsign: string, before: number | null) =>
  get<Cards>(`/qsl/${encodeURIComponent(callsign)}${query("before", before)}`);
