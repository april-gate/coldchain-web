/**
 * Each shipment is read on the chain it was created on (shipments.blockchain_url),
 * never the current default, so devnet demos keep verifying after the switch
 * to mainnet.
 *
 * Run:  npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SOLANA_DEVNET, SOLANA_MAINNET, chainOf, serverRpcUrl, blockchainUrlForShipment }
  from "../public/shared/solana-programs.js";
import { onRequestGet as locate } from "../functions/api/chain/locate.js";

const DEV = "4JXLrE9xuAm8JqUxH8fG2yK7hNi7rB7GhDY3xVqKz1Q2";
const MAIN = "9wHqUj3aT2ybq9bxw8dXHgbdjVUemWx3NrPkfDJeQ6Co";
const db = (rows) => ({
  prepare: () => ({ bind: (id) => ({ first: async () => (id in rows ? rows[id] : null) }) }),
});
const DB = db({ [DEV]: { blockchain_url: SOLANA_DEVNET }, [MAIN]: { blockchain_url: SOLANA_MAINNET } });

test("chain records: devnet keeps its explorer cluster, mainnet has none", () => {
  assert.equal(chainOf(SOLANA_DEVNET).label, "Solana devnet");
  assert.equal(chainOf(SOLANA_DEVNET).explorerSuffix, "?cluster=devnet");
  assert.equal(chainOf(SOLANA_MAINNET).explorerSuffix, "");
  assert.equal(chainOf(undefined).cluster, "devnet");
  assert.equal(chainOf("https://example.invalid"), null);
});

test("the server calls each chain's keyed RPC, never the other chain's", () => {
  const env = { SOLANA_RPC_URL: "https://devnet.helius.example/?k", SOLANA_MAINNET_RPC_URL: "https://mainnet.helius.example/?k" };
  assert.equal(serverRpcUrl(env, SOLANA_DEVNET), env.SOLANA_RPC_URL);
  assert.equal(serverRpcUrl(env, SOLANA_MAINNET), env.SOLANA_MAINNET_RPC_URL);
  // Mainnet secret missing: fall back to the public mainnet RPC, not devnet's.
  assert.equal(serverRpcUrl({ SOLANA_RPC_URL: env.SOLANA_RPC_URL }, SOLANA_MAINNET), SOLANA_MAINNET);
});

test("a shipment's chain comes from its own row; unknown rows are devnet", async () => {
  assert.equal(await blockchainUrlForShipment(DB, DEV), SOLANA_DEVNET);
  assert.equal(await blockchainUrlForShipment(DB, MAIN), SOLANA_MAINNET);
  assert.equal(await blockchainUrlForShipment(DB, "nope"), SOLANA_DEVNET);
});

test("/api/chain/locate returns only the chain, per shipment", async () => {
  const call = async (a) => (await locate({ request: new Request("https://x/api/chain/locate?address=" + a), env: { WAITLIST_DB: DB } })).json();
  assert.deepEqual(await call(DEV), { ok: true, known: true, blockchain_url: SOLANA_DEVNET, label: "Solana devnet", explorer_suffix: "?cluster=devnet" });
  assert.equal((await call(MAIN)).label, "Solana mainnet");
  const unknown = await call("11111111111111111111111111111111");
  assert.equal(unknown.known, false);
  assert.equal(unknown.blockchain_url, SOLANA_DEVNET);
  assert.equal((await call("not-an-address")).ok, false);
});
