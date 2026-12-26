-- April Gate — where a shipment has been (cell tower), and each cell's
-- approximate position. Binding: WAITLIST_DB. Non-destructive and idempotent
-- (safe to re-run):
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipment_locations.sql --remote
--
-- Location is private: admin/operator/staff only (auth.can.location), never
-- the viewer role (its login is public), never in reading rows, never on
-- /verify, never in verdicts or evidence (a backend-resolved cell position is
-- not device-attested). Kept apart from readings on purpose, so temperatures
-- and location can never be selected or retained together by accident.

-- shipment_locations: one row per stretch of time a shipment's gateway spent
-- on the same cell. Written by /api/ingest from a cellular reading's `cell`:
-- same reporter and same cell as the shipment's latest row → last_seen_at and
-- samples move; otherwise a new row starts. So a parcel parked on one cell for
-- ten hours is one row, and the rows in order are the route. Times are server
-- receipt (the cell is the one in use when the reading was SENT).
CREATE TABLE IF NOT EXISTS shipment_locations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id   TEXT NOT NULL,
  device_serial TEXT NOT NULL,             -- the reporting gateway, lowercase hex
  source        TEXT NOT NULL,             -- 'cell' (room for 'gps' later)
  mcc           INTEGER,
  mnc           INTEGER,
  tac           INTEGER,
  cell_id       INTEGER,
  rat           TEXT,                      -- 'LTE CAT-M1' / 'LTE NB-IOT'
  rsrp          INTEGER,                   -- dBm at the latest sample, NULL = unknown
  first_seen_at TEXT NOT NULL,             -- 'YYYY-MM-DD HH:MM:SS' UTC
  last_seen_at  TEXT NOT NULL,
  samples       INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS shipment_locations_ship ON shipment_locations (shipment_id, id);

-- cell_locations: each cell's approximate position, looked up once and cached
-- by server/cell-location.js from OpenCelliD (secret OPENCELLID_KEY), off the
-- request's critical path. A miss is cached too (lat/lon NULL) and retried
-- after 3 days. Data: Cell tower data from OpenCelliD, CC BY-SA 4.0 (credited
-- on the map).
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
