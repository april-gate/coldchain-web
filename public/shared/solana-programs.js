/**
 * April Gate — the device_registry programs a shipment can live on.
 *
 * LEGACY  APRBVwwJ…  the original devnet program. Every shipment created before
 *         2026-12-11, including all demo shipments. Devices are separate
 *         DeviceAssignment accounts; proofs are single `submit_proof` calls.
 * CURRENT APRN34en…  the Option A release (coldchain-programs CHANGELOG,
 *         2026-12-10/11). Devices live inside the Shipment account
 *         (`add_devices`); proofs are batched (`submit_proofs`). New shipments
 *         are created here.
 *
 * Both keep the same Shipment prefix: 8 discriminator ‖ 32 authority ‖ 32 nonce
 * ‖ 32 manifest_commitment, so the config check (bytes 72..104) is the same on
 * either. Everything after that differs; read it per program.
 *
 * A shipment's program is stored per row (shipments.program_id); rows from
 * before the column existed default to LEGACY.
 */

export const LEGACY_PROGRAM_ID = "APRBVwwJJeStD5wShyg4HivneDYj4TCPYKtSFX5F4jez";
export const CURRENT_PROGRAM_ID = "APRN34enDv9Z92qYjqJTcPfeURxTDQ1hjAZdn5oC6iUP";

/** The program a stored shipment row lives on. */
export const programIdOf = (row) => (row && row.program_id) || LEGACY_PROGRAM_ID;

/**
 * The chain a shipment was created and proved on (shipments.blockchain_url).
 * A public RPC address names the chain; it is never the keyed RPC the server
 * actually calls. Every shipment before the column existed is on Solana devnet
 * (the column default). New shipments are created on CREATE_BLOCKCHAIN_URL:
 * switch it to SOLANA_MAINNET when April Gate moves to mainnet. Room for
 * non-Solana chains later.
 */
export const SOLANA_DEVNET = "https://api.devnet.solana.com";
export const SOLANA_MAINNET = "https://api.mainnet-beta.solana.com";
export const CREATE_BLOCKCHAIN_URL = SOLANA_DEVNET;
export const blockchainUrlOf = (row) => (row && row.blockchain_url) || SOLANA_DEVNET;

/**
 * What each chain needs, keyed by blockchain_url. `serverRpcVar` names the
 * Pages secret holding the keyed RPC the server calls for that chain (Helius
 * etc.); `keypairVar` the custodial wallet that creates shipments there.
 * Browsers call the public address itself.
 */
export const CHAINS = {
  [SOLANA_DEVNET]:  { family: "solana", cluster: "devnet", label: "Solana devnet",
                      explorerSuffix: "?cluster=devnet", serverRpcVar: "SOLANA_RPC_URL", keypairVar: "APRILGATE_DEVNET_KEYPAIR" },
  [SOLANA_MAINNET]: { family: "solana", cluster: "mainnet-beta", label: "Solana mainnet",
                      explorerSuffix: "", serverRpcVar: "SOLANA_MAINNET_RPC_URL", keypairVar: "APRILGATE_MAINNET_KEYPAIR" },
};

/** The chain record for a blockchain_url (missing → devnet; unknown → null). */
export function chainOf(blockchainUrl) {
  return CHAINS[blockchainUrl || SOLANA_DEVNET] || null;
}

/** The RPC the server should call for this chain: its keyed secret, else the public address. */
export function serverRpcUrl(env, blockchainUrl) {
  const url = blockchainUrl || SOLANA_DEVNET;
  const c = CHAINS[url];
  const keyed = c && env && env[c.serverRpcVar];
  return (typeof keyed === "string" && keyed.trim()) || url;
}

/** The chain of a stored shipment, by its on-chain address (unknown address → devnet). */
export async function blockchainUrlForShipment(db, shipmentId) {
  if (!db) return SOLANA_DEVNET;
  const row = await db.prepare("SELECT blockchain_url FROM shipments WHERE shipment_id = ?").bind(String(shipmentId)).first();
  return blockchainUrlOf(row);
}

/** sha256("global:create_shipment")[0..8]; unchanged between the two programs. */
export const CREATE_SHIPMENT_DISCRIMINATOR = Uint8Array.from([67, 64, 17, 114, 30, 143, 249, 247]);

/** CURRENT: 1..=MAX_DEVICES devices per shipment (logic.rs MAX_DEVICES). */
export const MAX_DEVICES = 32;

/**
 * Instruction data for CURRENT `create_shipment(nonce, manifest_commitment,
 * expected_device_count)`: discriminator ‖ nonce ‖ commitment ‖ u8 count.
 * Accounts are unchanged: [shipment PDA (init, w), authority (signer, w), system_program].
 */
export function createShipmentData(nonce, commitment, expectedDeviceCount) {
  if (!(nonce instanceof Uint8Array) || nonce.length !== 32) throw new Error("nonce must be 32 bytes");
  if (!(commitment instanceof Uint8Array) || commitment.length !== 32) throw new Error("commitment must be 32 bytes");
  if (!Number.isInteger(expectedDeviceCount) || expectedDeviceCount < 1 || expectedDeviceCount > MAX_DEVICES) {
    throw new Error(`expected_device_count must be 1..${MAX_DEVICES}`);
  }
  const data = new Uint8Array(8 + 32 + 32 + 1);
  data.set(CREATE_SHIPMENT_DISCRIMINATOR, 0);
  data.set(nonce, 8);
  data.set(commitment, 40);
  data[72] = expectedDeviceCount;
  return data;
}
