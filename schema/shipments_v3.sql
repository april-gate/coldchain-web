-- April Gate — shipments migration v3: deployment type + private provisioning.
-- Binding: WAITLIST_DB.  Non-destructive: adds a column and a table only.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_v3.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_v3.sql --remote
-- MUST be applied before deploying the code that reads `type`
-- (functions/api/shipments/list.js, get.js, create.js).
--
-- `type`: 'shipment' | 'long_term_monitoring'. Every existing row is a shipment
-- (the DEFAULT backfills them). Their config_json / config_version are untouched,
-- so v1.0 and v2.0 shipments display and verify exactly as before.
--
-- deployment_private: private provisioning (operator contact), one row per
-- deployment. NEVER part of the anchored config or its hash, never returned by
-- any API; will be scoped to the owner account with sign-in.
-- WiFi credentials are never stored here or anywhere server-side: they go only
-- to the device itself.

ALTER TABLE shipments ADD COLUMN type TEXT NOT NULL DEFAULT 'shipment';

CREATE TABLE IF NOT EXISTS deployment_private (
  shipment_id     TEXT PRIMARY KEY REFERENCES shipments(shipment_id),
  operator_name   TEXT,
  operator_email  TEXT,
  operator_phone  TEXT,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
