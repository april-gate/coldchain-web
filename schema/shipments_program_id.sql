-- April Gate — which device_registry program each shipment lives on.
-- Binding: WAITLIST_DB.  Non-destructive: adds one column.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_program_id.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_program_id.sql --remote
--
-- Every shipment created before this column existed is on the original devnet
-- program, so that is the column default: existing rows read it without being
-- rewritten. New shipments store the program they were created on explicitly.
-- See public/shared/solana-programs.js.

ALTER TABLE shipments ADD COLUMN program_id TEXT NOT NULL DEFAULT 'APRBVwwJJeStD5wShyg4HivneDYj4TCPYKtSFX5F4jez';
