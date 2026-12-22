-- April Gate — each shipment's Solana network is fixed at creation.
-- Binding: WAITLIST_DB. Applied by scripts/migrate-network.mjs (never by hand),
-- AFTER it has converted every shipments.blockchain_url to a network name.
-- Idempotent: every statement is IF NOT EXISTS.
--
-- shipments.blockchain_url, DESPITE ITS NAME, holds the network NAME:
-- 'devnet' or 'mainnet' (was the public RPC address before 2026-12; the name
-- is kept to avoid churn). The mapping from a name to RPC secret, fee payer,
-- program and Explorer links lives in code only: chainFor() in
-- public/shared/solana-programs.js.
--
-- SQLite can't add a CHECK to an existing column, so the rules are triggers:
--   * a new row must name devnet or mainnet (the column's old URL DEFAULT can
--     never be stored silently: an INSERT without the column is refused too);
--   * once stored, the network never changes.
-- The column shipments.network is legacy and not read for any decision.
--
-- organizations.default_network (added by the script, with its own CHECK) is
-- the network new shipments of that organization go to unless April Gate staff
-- choose otherwise.

CREATE TRIGGER IF NOT EXISTS shipments_network_valid_insert
BEFORE INSERT ON shipments
WHEN NEW.blockchain_url IS NULL OR NEW.blockchain_url NOT IN ('devnet', 'mainnet')
BEGIN
  SELECT RAISE(ABORT, 'shipments.blockchain_url must be devnet or mainnet');
END;

CREATE TRIGGER IF NOT EXISTS shipments_network_immutable
BEFORE UPDATE OF blockchain_url ON shipments
WHEN NEW.blockchain_url IS NOT OLD.blockchain_url
BEGIN
  SELECT RAISE(ABORT, 'shipments.blockchain_url is fixed at creation');
END;
