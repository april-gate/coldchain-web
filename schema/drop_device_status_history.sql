-- April Gate — remove device_status_history (2026-12-26).
-- Binding: WAITLIST_DB. Idempotent:
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/drop_device_status_history.sql --remote
--
-- Battery history is internal analytics, not customer-facing, so it lives only
-- in ingest_log (every upload verbatim). device_status keeps the latest battery
-- for the dashboard. The few rows this table held are also in ingest_log.

DROP INDEX IF EXISTS device_status_history_ship;
DROP TABLE IF EXISTS device_status_history;
