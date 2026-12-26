-- April Gate — approximate position of each LTE cell, looked up once and cached.
-- Binding: WAITLIST_DB. Non-destructive and idempotent (safe to re-run):
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/cell_locations.sql --remote
--
-- Filled by server/cell-location.js from OpenCelliD (secret OPENCELLID_KEY),
-- off the ingest request's critical path. A miss is cached too (lat/lon NULL)
-- and retried after MISS_RETRY_DAYS. The cell's estimated position, not the
-- device's: shown only as "approximate (±accuracy)", to admin/operator/staff,
-- never on /verify, never in verdicts or evidence (not device-attested).
-- Data: Cell tower data from OpenCelliD, CC BY-SA 4.0 (credited on the map).

CREATE TABLE IF NOT EXISTS cell_locations (
  mcc         INTEGER NOT NULL,
  mnc         INTEGER NOT NULL,
  tac         INTEGER NOT NULL,
  cell_id     INTEGER NOT NULL,
  lat         REAL,                       -- NULL = not found (cached miss)
  lon         REAL,
  accuracy_m  INTEGER,                    -- provider's range estimate, metres
  provider    TEXT NOT NULL,
  resolved_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (mcc, mnc, tac, cell_id)
);
