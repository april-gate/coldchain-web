-- April Gate — stamp each reading with the device's identity key at receipt.
-- Binding: WAITLIST_DB. Non-destructive: adds one nullable column.
-- Apply with scripts/stamp-reading-keys.mjs (adds the column if missing, then
-- fills existing rows only where the key is proven by the shipment's Solana
-- record). Plain apply (not idempotent: run once):
--   npx wrangler d1 execute aprilgate-waitlist --file=./schema/readings_device_identity.sql --remote
--
-- device_identity_pub: the device's P-256 identity public key (b64url, as
-- device_identity.identity_pub) for the serial at the moment the reading was
-- received. The dashboard ties a reading to an on-chain device by this key, so
-- re-provisioning or recycling a board (same serial, new key) never moves or
-- hides an older shipment's readings. NULL = not stamped (older rows whose key
-- couldn't be proven); the dashboard then falls back to the serial plus
-- device_identity_history. Same trust as device_serial: ingest is authenticated
-- by the shared ingest key, and the key comes from our registry, never the upload.

ALTER TABLE readings ADD COLUMN device_identity_pub TEXT;
