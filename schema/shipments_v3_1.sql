-- April Gate — migration v3.1: deployment change log (WiFi changes on monitors).
-- Binding: WAITLIST_DB.  Non-destructive: adds one table.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_v3_1.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_v3_1.sql --remote
--
-- Records THAT something changed on a device, never the values: there is no
-- column for an SSID, password or key, by design. WiFi credentials are never
-- stored server-side; they go only to the device, over Bluetooth.
-- The provisioning PUBLIC key needs no table: it lives in the monitor's
-- committed config (config_json, config v3.1).

CREATE TABLE IF NOT EXISTS deployment_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  shipment_id TEXT NOT NULL REFERENCES shipments(shipment_id),
  event       TEXT NOT NULL,          -- 'wifi_updated'
  device_id   TEXT NOT NULL,
  actor       TEXT NOT NULL,          -- 'operator' until sign-in exists
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_deployment_events_shipment ON deployment_events (shipment_id, created_at DESC);
