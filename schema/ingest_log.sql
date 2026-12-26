-- April Gate — every upload to /api/ingest exactly as received, for our own
-- troubleshooting and analytics. Binding: WAITLIST_DB. Idempotent:
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/ingest_log.sql --remote
--
-- INTERNAL ONLY: holds everything a device sends, location included, so no
-- page or API ever reads it (test/ingest-log.test.mjs enforces this). Query it
-- with wrangler. Nothing is deleted automatically; archive old rows by hand.
-- One row per authenticated POST, accepted or rejected (status = the HTTP
-- status returned), so a bad upload can be analyzed too.

CREATE TABLE IF NOT EXISTS ingest_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at   TEXT NOT NULL DEFAULT (datetime('now')),
  shipment_id   TEXT,                      -- as sent (NULL if unreadable)
  device_serial TEXT,                      -- as sent, lowercase hex (NULL if absent/invalid)
  status        INTEGER NOT NULL,          -- HTTP status returned to the device
  body          TEXT NOT NULL,             -- the request body exactly as received (capped, see truncated)
  truncated     INTEGER NOT NULL DEFAULT 0,
  source_ip     TEXT
);
CREATE INDEX IF NOT EXISTS ingest_log_ship ON ingest_log (shipment_id, id);
CREATE INDEX IF NOT EXISTS ingest_log_serial ON ingest_log (device_serial, id);
