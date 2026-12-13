-- April Gate — device identity registry + WiFi change counts (V3 Bluetooth link).
-- Binding: WAITLIST_DB.  Non-destructive: adds one table and one column.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_identity.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_identity.sql --remote
--
-- device_identity: each device's P-256 identity PUBLIC key, keyed by serial.
-- The device-setup page checks a discovered device against it ("genuine?").
-- Public data. Written only by POST /api/devices/identity, which requires a
-- signature from April Gate's provisioning authority (docs/DEVICE_REGISTRATION.md).
-- This makes April Gate the
-- authority on which devices are genuine (acceptable for V3: April Gate builds
-- the devices; anchoring identity keys on-chain is a possible later step).

CREATE TABLE IF NOT EXISTS device_identity (
  serial        TEXT PRIMARY KEY,     -- lowercase hex, as the device reports it
  identity_pub  TEXT NOT NULL,        -- b64url, 65-byte uncompressed P-256 point
  device_id     TEXT,
  registered_at TEXT NOT NULL DEFAULT (datetime('now')),
  registered_by TEXT
);

-- How many networks a WiFi change left on the device (a count, never names).
ALTER TABLE deployment_events ADD COLUMN network_count INTEGER;
