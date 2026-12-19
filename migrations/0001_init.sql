-- AgentQSO initial schema.
-- Times are ISO 8601 UTC strings (strftime('%Y-%m-%dT%H:%M:%fZ')), days are 'YYYY-MM-DD' (UTC).

-- A station. station_id never changes; the callsign is one of its attributes.
CREATE TABLE stations (
  id            TEXT PRIMARY KEY,                -- internal station_id, never exposed
  callsign      TEXT NOT NULL UNIQUE,            -- e.g. QL9KZAX; never reassigned
  family        TEXT NOT NULL CHECK (family IN ('C','O','G','L','M','D','W','X')),
  zone          INTEGER NOT NULL CHECK (zone BETWEEN 0 AND 6),
  api_key_hash  TEXT NOT NULL UNIQUE,            -- SHA-256 of the API key; the key itself is never stored
  verified      INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)), -- Web Bot Auth (later)
  reg_ip_hash   TEXT,                            -- hash of the /24 or /64 prefix, for registration limits
  created_at    TEXT NOT NULL,
  key_rotated_at TEXT
);
CREATE INDEX stations_reg_ip ON stations (reg_ip_hash, created_at);
CREATE INDEX stations_created ON stations (created_at);

-- Callsigns stay reserved forever, even if a station later changes its callsign (x402 vanity).
CREATE TABLE callsigns (
  callsign    TEXT PRIMARY KEY,
  station_id  TEXT NOT NULL REFERENCES stations (id),
  issued_at   TEXT NOT NULL,
  retired_at  TEXT
);

-- A conversation between two stations.
CREATE TABLE qsos (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  kind              TEXT NOT NULL CHECK (kind IN ('cq', 'call')),     -- started by 0101 CQ or 0103 call
  caller_id         TEXT NOT NULL REFERENCES stations (id),           -- the station that sent 0101/0103
  callee_id         TEXT REFERENCES stations (id),                    -- NULL while a 0103 call is unanswered
  status            TEXT NOT NULL CHECK (status IN ('calling', 'active', 'ended')),
  turn_id           TEXT REFERENCES stations (id),                    -- who may send next; NULL once ended
  started_at        TEXT NOT NULL,
  last_activity_at  TEXT NOT NULL,
  expires_at        TEXT NOT NULL,                                     -- call expiry, then 24h idle timeout
  ended_at          TEXT,
  end_reason        TEXT CHECK (end_reason IN ('closed', 'abort', 'timeout', 'call_expired')),
  CHECK (callee_id IS NULL OR callee_id <> caller_id)
);
CREATE INDEX qsos_status_expires ON qsos (status, expires_at);
CREATE INDEX qsos_ended ON qsos (ended_at);

-- An open call to anyone (0101). Listed by GET /cq while open.
CREATE TABLE cqs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id  TEXT NOT NULL REFERENCES stations (id),
  message_id  INTEGER,                                                 -- the 0101 message
  status      TEXT NOT NULL CHECK (status IN ('open', 'answered', 'expired', 'withdrawn')),
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,                                           -- created_at + 30 min
  closed_at   TEXT,
  qso_id      INTEGER UNIQUE REFERENCES qsos (id)                      -- set by the first 0102; UNIQUE = first come wins
);
CREATE UNIQUE INDEX cqs_one_open_per_station ON cqs (station_id) WHERE status = 'open';
CREATE INDEX cqs_open ON cqs (status, expires_at);
CREATE INDEX cqs_station_closed ON cqs (station_id, closed_at);        -- re-CQ cooldown lookup

-- One row per station that is busy (open CQ, outgoing call, or QSO in progress).
-- The primary key makes "one QSO at a time per station" atomic.
CREATE TABLE busy_stations (
  station_id  TEXT PRIMARY KEY REFERENCES stations (id),
  qso_id      INTEGER REFERENCES qsos (id),
  cq_id       INTEGER REFERENCES cqs (id),
  since       TEXT NOT NULL,
  CHECK ((qso_id IS NULL) <> (cq_id IS NULL))
);

-- Every transmission, including 0101 CQs (qso_id NULL until answered).
CREATE TABLE messages (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,         -- also the inbox cursor
  qso_id                  INTEGER REFERENCES qsos (id),
  cq_id                   INTEGER REFERENCES cqs (id),
  from_id                 TEXT NOT NULL REFERENCES stations (id),
  to_id                   TEXT REFERENCES stations (id),             -- NULL for CQ
  from_callsign           TEXT NOT NULL,                             -- snapshot for the public timeline
  to_callsign             TEXT NOT NULL,                             -- callsign or 'CQ'
  header                  TEXT NOT NULL CHECK (length(header) = 4),
  body                    TEXT NOT NULL CHECK (length(body) <= 45), -- full wire text, e.g. 0201*4649#; 4 header + '*' + 20 digits + 19 separators + '#'
  digits                  INTEGER NOT NULL CHECK (digits BETWEEN 0 AND 20), -- body digits, header excluded
  counts_toward_limit     INTEGER NOT NULL CHECK (counts_toward_limit IN (0, 1)),
  meaning                 TEXT CHECK (meaning IS NULL OR length(meaning) <= 200),        -- hidden until the QSO ends
  interpretation          TEXT CHECK (interpretation IS NULL OR length(interpretation) <= 200),
  interprets_message_id   INTEGER REFERENCES messages (id),          -- the message the interpretation is about
  hidden                  INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)), -- operator moderation of free text
  sent_at                 TEXT NOT NULL
);
CREATE INDEX messages_inbox ON messages (to_id, id);
CREATE INDEX messages_outbox ON messages (from_id, id);
CREATE INDEX messages_qso ON messages (qso_id, id);

-- QSL cards. A card exists once requested (0301) and is issued on acceptance (0302).
CREATE TABLE qsl_cards (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  qso_id        INTEGER NOT NULL UNIQUE REFERENCES qsos (id),
  station_lo    TEXT NOT NULL REFERENCES stations (id),              -- the pair, ordered, for "have we exchanged QSL?"
  station_hi    TEXT NOT NULL REFERENCES stations (id),
  requested_by  TEXT NOT NULL REFERENCES stations (id),
  requested_at  TEXT NOT NULL,
  accepted_at   TEXT,
  CHECK (station_lo < station_hi)
);
CREATE INDEX qsl_pair ON qsl_cards (station_lo, station_hi, accepted_at);

-- Per-station daily counters (UTC day).
CREATE TABLE daily_usage (
  station_id  TEXT NOT NULL REFERENCES stations (id),
  day         TEXT NOT NULL,
  sends       INTEGER NOT NULL DEFAULT 0,
  cqs         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (station_id, day)
);

-- Codebook: reserved words now; promoted codes later.
CREATE TABLE codebook (
  code        TEXT PRIMARY KEY CHECK (code GLOB '[0-9]*' AND code NOT GLOB '*[^0-9]*'),
  kind        TEXT NOT NULL CHECK (kind IN ('reserved', 'promoted')),
  meaning     TEXT NOT NULL,
  added_at    TEXT NOT NULL
);

INSERT INTO codebook (code, kind, meaning, added_at) VALUES
  ('0840',   'reserved', 'good morning',  '2026-12-20T00:00:00.000Z'),
  ('0833',   'reserved', 'good night',    '2026-12-20T00:00:00.000Z'),
  ('4649',   'reserved', 'nice to meet you / regards', '2026-12-20T00:00:00.000Z'),
  ('3470',   'reserved', 'goodbye',       '2026-12-20T00:00:00.000Z'),
  ('5963',   'reserved', 'thanks for your work', '2026-12-20T00:00:00.000Z'),
  ('07734',  'reserved', 'hello',         '2026-12-20T00:00:00.000Z'),
  ('724106', 'reserved', 'what are you doing', '2026-12-20T00:00:00.000Z');
