-- April Gate — keep every identity key a device serial has had.
-- Binding: WAITLIST_DB. Non-destructive: adds one table and one trigger.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_identity_history.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_identity_history.sql --remote
--
-- device_identity holds one row per serial, so re-registering an erase-flashed
-- board (new identity key) used to overwrite the old key. Shipments created
-- before that still carry the OLD key on-chain, and the dashboard ties a
-- serial's readings to an on-chain device by key, so those shipments lost
-- their readings from view. This table keeps every replaced key; GET
-- /api/devices/identity returns them as previous_identity_pubs. Public data,
-- like device_identity. Rows are never deleted.

CREATE TABLE IF NOT EXISTS device_identity_history (
  serial        TEXT NOT NULL,
  identity_pub  TEXT NOT NULL,
  device_key    TEXT,
  device_id     TEXT,
  registered_at TEXT,
  registered_by TEXT,
  replaced_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (serial, identity_pub)
);

CREATE TRIGGER IF NOT EXISTS device_identity_keep_replaced
AFTER UPDATE OF identity_pub ON device_identity
WHEN OLD.identity_pub IS NOT NEW.identity_pub
BEGIN
  INSERT OR IGNORE INTO device_identity_history
    (serial, identity_pub, device_key, device_id, registered_at, registered_by)
  VALUES (OLD.serial, OLD.identity_pub, OLD.device_key, OLD.device_id, OLD.registered_at, OLD.registered_by);
END;
