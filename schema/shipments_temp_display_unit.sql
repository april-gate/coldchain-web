-- April Gate: each shipment's temperature display unit.
-- Binding: WAITLIST_DB. Run once per database (not idempotent: ADD COLUMN fails
-- if it already exists).
--
-- A display preference only. Every temperature stored, anchored and verified is
-- degrees Celsius (temp_c_min / temp_c_max, the config JSON, readings, Verify).
-- 'F' makes the operator shipment page and dashboard show this shipment in °F.
-- Shipments made before this column existed were entered in °C and read 'C'.
ALTER TABLE shipments ADD COLUMN temp_display_unit TEXT NOT NULL DEFAULT 'C' CHECK (temp_display_unit IN ('C', 'F'));
