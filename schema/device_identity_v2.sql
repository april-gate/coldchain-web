-- April Gate — device_identity migration v2: store the device's chain key.
-- Binding: WAITLIST_DB. Touches only the `device_identity` table.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_identity_v2.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_identity_v2.sql --remote
--
-- device_key: the device's Ed25519 chain key (the "attestation pubkey" in the
-- boot log), lowercase hex, 32 bytes. It is the device_key in the Option A
-- shipment's device list. NULL for devices registered before this column.

ALTER TABLE device_identity ADD COLUMN device_key TEXT;
