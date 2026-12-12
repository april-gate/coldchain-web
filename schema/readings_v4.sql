-- April Gate — readings migration v4: keep the raw GPS result per reading.
-- Binding: WAITLIST_DB. Touches only the `readings` table.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/readings_v4.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/readings_v4.sql --remote
--
-- Gateway firmware now sends a `gps` object with readings: a position, or
-- { "fix": false, "reason": ... }. Nothing reads it yet; it is stored verbatim
-- (as JSON text) so the data isn't lost before a feature uses it.
-- NULL = the device sent no `gps` field.

ALTER TABLE readings ADD COLUMN gps_json TEXT;
