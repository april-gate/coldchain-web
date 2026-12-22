-- April Gate — which chain each shipment was created and proved on.
--
-- SUPERSEDED (2026-12): the column now holds the network NAME, 'devnet' or
-- 'mainnet', converted by scripts/migrate-network.mjs and enforced by
-- schema/shipments_network.sql. The comment below describes the original form.
-- Binding: WAITLIST_DB.  Non-destructive: adds one column.
-- Apply:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_blockchain_url.sql --local
--         npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments_blockchain_url.sql --remote
--
-- The value is the chain's public RPC address (never a keyed RPC URL), so it
-- names the chain: https://api.devnet.solana.com or
-- https://api.mainnet-beta.solana.com today, other chains later. Every shipment
-- created before this column existed is on Solana devnet, so that is the
-- default: existing rows read it without being rewritten. New shipments store
-- the chain they were created on explicitly (CREATE_BLOCKCHAIN_URL in
-- public/shared/solana-programs.js).

ALTER TABLE shipments ADD COLUMN blockchain_url TEXT NOT NULL DEFAULT 'https://api.devnet.solana.com';
