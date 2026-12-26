-- April Gate — boot reason on every reading, plus battery history.
-- Binding: WAITLIST_DB. Non-destructive: adds nullable columns and one table.
-- Apply ONCE (ALTER TABLE ADD COLUMN is not idempotent; a second run fails on
-- the first ALTER and changes nothing):
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/readings_boot_battery.sql --remote
--
-- Location (the serving cell) is NOT on readings: it is the shipment's, kept
-- in shipment_locations (schema/shipment_locations.sql).
-- readings.boot_json   { reset_reason, uptime_s }: why/when the board last started.
-- Battery is NOT on readings: device_status_history below is its one history
-- (every device, the gateway included); device_status keeps the latest.
--
-- device_status_history: one row per device_status entry (gateway and
-- auxiliary devices), unique on (device_serial, status_at) so a repeat upload
-- is ignored. device_status (latest only) stays as the dashboard's source.
-- About 100 rows/day/device at a 15-minute interval.

ALTER TABLE readings ADD COLUMN boot_json TEXT;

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
