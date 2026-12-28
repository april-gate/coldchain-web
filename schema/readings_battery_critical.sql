-- April Gate: the gateway's "battery critical" flag on a reading.
-- Binding: WAITLIST_DB. Run once per database (ADD COLUMN is not idempotent).
--
-- At 5 % battery or less the gateway sends one last reading with
-- "battery_critical": true, then stops reporting until it is charged back to
-- 10 % or more. 1 = that last reading; NULL = any other reading (only a JSON
-- true counts). The dashboard shows "battery critically low, paused" while a
-- device's latest reading carries it, and treats the silence after it as a
-- pause, not an outage. Not on-chain, not in the config, never on Verify.
ALTER TABLE readings ADD COLUMN battery_critical INTEGER;
