-- April Gate — boot reason on every reading (the dashboard's restart flag).
-- Binding: WAITLIST_DB. Non-destructive: adds one nullable column.
-- Apply ONCE (ALTER TABLE ADD COLUMN is not idempotent):
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/readings_boot.sql --remote
--
-- readings.boot_json   { reset_reason, uptime_s }: why/when the board last started.
--
-- Not on readings, by design: location (the shipment's, in shipment_locations,
-- schema/shipment_locations.sql) and battery (latest in device_status; its
-- history is internal analytics and lives only in ingest_log). Rule: only
-- customer-facing data gets its own table.
--
-- (Applied to production and staging 2026-12-26 as readings_boot_battery.sql,
-- which also created device_status_history; schema/drop_device_status_history.sql
-- removes that table.)

ALTER TABLE readings ADD COLUMN boot_json TEXT;
