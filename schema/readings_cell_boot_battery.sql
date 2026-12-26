-- April Gate — cell, boot and battery on every reading, plus battery history.
-- Binding: WAITLIST_DB. Non-destructive: adds nullable columns and one table.
-- Apply ONCE (ALTER TABLE ADD COLUMN is not idempotent; a second run fails on
-- the first ALTER and changes nothing):
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/readings_cell_boot_battery.sql --remote
--
-- readings.cell_json   the serving LTE cell when the reading was SENT over
--                      cellular, verbatim (rat, mcc, mnc, tac, cell_id, rsrp).
--                      An identity, not coordinates. NULL = sent over WiFi,
--                      backlogged, or the cell was malformed (dropped, the
--                      reading kept). Location-like: never on /verify, never
--                      in reading rows sent to the browser, never evidence.
-- readings.boot_json   { reset_reason, uptime_s }: why/when the board last started.
-- readings.battery_*   the uploading device's own battery at this reading
--                      (top-level fields; 255 / 0 unknowns stored as NULL).
--
-- device_status_history: one row per device_status entry (gateway and
-- auxiliary devices), unique on (device_serial, status_at) so a repeat upload
-- is ignored. device_status (latest only) stays as the dashboard's source.
-- About 100 rows/day/device at a 15-minute interval.

ALTER TABLE readings ADD COLUMN cell_json TEXT;
ALTER TABLE readings ADD COLUMN boot_json TEXT;
ALTER TABLE readings ADD COLUMN battery_pct INTEGER;
ALTER TABLE readings ADD COLUMN battery_mv INTEGER;
ALTER TABLE readings ADD COLUMN charging INTEGER;

CREATE TABLE IF NOT EXISTS device_status_history (
  shipment_id   TEXT NOT NULL,
  device_serial TEXT NOT NULL,             -- lowercase hex, as readings.device_serial
  battery_pct   INTEGER,                   -- 0..100, NULL = unknown
  battery_mv    INTEGER,                   -- millivolts, NULL = unknown
  charging      INTEGER,                   -- 1 yes, 0 no, NULL = unknown
  status_at     INTEGER NOT NULL,          -- unix seconds the device measured it
  received_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (device_serial, status_at)
);
CREATE INDEX IF NOT EXISTS device_status_history_ship ON device_status_history (shipment_id, device_serial, status_at);
