-- April Gate — latest battery status per device on a shipment (dashboard only).
-- Binding: WAITLIST_DB. Non-destructive: adds one table.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_status.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_status.sql --remote
--
-- One row per (shipment, device serial), overwritten in place: LATEST VALUE
-- ONLY, never history. Written by /api/ingest from the optional
-- `device_status` array (docs/INGEST.md), only when the entry's status_at is
-- newer than battery_at, so an out-of-order upload never overwrites a newer
-- value. Read by the dashboard's Devices card via /api/readings, signed in and
-- scoped to the shipment's organization.
--
-- Not on-chain, not in verdicts, proofs, compliance, the canonical config or
-- the Verify page. Kept per shipment (not on device_identity, which is public
-- and shared across organizations) so one organization's uploads can never
-- change what another organization sees.

CREATE TABLE IF NOT EXISTS device_status (
  shipment_id   TEXT NOT NULL,
  device_serial TEXT NOT NULL,             -- lowercase hex, as readings.device_serial
  battery_pct   INTEGER,                   -- 0..100, NULL = unknown
  battery_mv    INTEGER,                   -- millivolts, NULL = unknown
  charging      INTEGER,                   -- 1 yes, 0 no, NULL = unknown
  battery_at    INTEGER NOT NULL,          -- unix seconds the device measured it
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (shipment_id, device_serial)
);
