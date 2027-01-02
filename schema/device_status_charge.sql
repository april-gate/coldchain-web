-- April Gate — why a plugged-in device is not charging (dashboard tooltip only).
-- Binding: WAITLIST_DB. Non-destructive: adds nullable columns to device_status.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_status_charge.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/device_status_charge.sql --remote
--
-- Latest value only, like the rest of device_status. Display only: never in
-- alerts, compliance, verdicts or excursions. Older firmware sends none of
-- these, so every column stays NULL for those devices.

ALTER TABLE device_status ADD COLUMN usb_power        INTEGER;  -- 1 USB-C power present, 0 not, NULL unknown
ALTER TABLE device_status ADD COLUMN charge_hold      TEXT;     -- why not charging (cell_cold, probe_warming, full, ...)
ALTER TABLE device_status ADD COLUMN charge_starts_at TEXT;     -- ISO-8601 UTC, with probe_warming only
ALTER TABLE device_status ADD COLUMN charge_rule      TEXT;     -- cell, cell_too_cold or probe
ALTER TABLE device_status ADD COLUMN battery_temp_c   REAL;     -- the battery's own temperature, °C
