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
 * The Solana network a shipment lives on: shipments.blockchain_url. Despite the
 * column's name it holds the network NAME, "devnet" or "mainnet", set once at
 * creation and never changed (schema/shipments_network.sql). Devnet is April
 * Gate's test network and the home of every shipment created before the move
 * to mainnet; mainnet is production.
 *
 * This is the ONE mapping from a network name to everything a route needs:
 * the server's RPC (an environment secret, never sent to the browser), the fee
 * payer, the programs, the Explorer links. Every route reaches it through
 * chainFor(shipment, env); none builds an RPC connection or an Explorer link
 * any other way. A value that isn't a known network is an error, never a
 * silent default. The database value never names a secret directly.
 *
 * Browsers (verify page, dashboard, record page, device setup) read the chain
 * through `browserRpc`, our read-only relay /api/chain/rpc/<network>, which
 * forwards to the network's own RPC: Solana's public mainnet RPC refuses
 * requests from web pages on our origin ("Access forbidden"). The relay path
 * is the only RPC address ever sent to a browser; `publicRpc` stays as
 * documentation of each network's public endpoint and is never served.
 */
export const NETWORKS = Object.freeze(["devnet", "mainnet"]);
const NETWORK_MAP = Object.freeze({
  devnet: Object.freeze({
    label: "Solana devnet", cluster: "devnet", test: true,
    rpcVar: "DEVNET_URL", keypairVar: "APRILGATE_DEVNET_KEYPAIR",
    programId: CURRENT_PROGRAM_ID,
    programIds: Object.freeze([LEGACY_PROGRAM_ID, CURRENT_PROGRAM_ID]),
    publicRpc: "https://api.devnet.solana.com",
    browserRpc: "/api/chain/rpc/devnet",
    explorerSuffix: "?cluster=devnet",
  }),
  mainnet: Object.freeze({
    label: "Solana mainnet", cluster: "mainnet-beta", test: false,
    rpcVar: "MAINNET_URL", keypairVar: "APRILGATE_MAINNET_KEYPAIR",
    programId: CURRENT_PROGRAM_ID,                    // same program ID as devnet
    programIds: Object.freeze([CURRENT_PROGRAM_ID]),  // the legacy program was never on mainnet
    publicRpc: "https://api.mainnet-beta.solana.com",
    browserRpc: "/api/chain/rpc/mainnet",
    explorerSuffix: "",
  }),
});
/** Where a shipment April Gate has no record of is looked for (verify page). */
export const UNKNOWN_SHIPMENT_NETWORK = "mainnet";

/** A network that isn't known, or a known one this server has no secret for. */
export class ChainConfigError extends Error {}

export const isNetwork = (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(NETWORK_MAP, v);

/**
 * Everything about one shipment's network. `shipment` is its row (or any
 * object with blockchain_url); `env` holds the secrets. Throws ChainConfigError
 * for an unknown network. A missing secret only throws when it's used
 * (rpcUrl() / keypairJson()), so pages that read the public record still work
 * for a network this server isn't configured for.
 */
export function chainFor(shipment, env) {
  const network = shipment && shipment.blockchain_url;
  if (!isNetwork(network)) {
    throw new ChainConfigError(`Unknown Solana network ${JSON.stringify(network ?? null)} on this shipment.`);
  }
  const n = NETWORK_MAP[network];
  const secret = (name) => {
    const v = env && env[name];
    if (typeof v !== "string" || !v.trim()) {
      throw new ChainConfigError(`${n.label} is not configured on this server (${name} is not set).`);
    }
    return v.trim();
  };
  return Object.freeze({
    network, label: n.label, cluster: n.cluster, test: n.test,
    programId: n.programId, programIds: n.programIds,
    publicRpc: n.publicRpc, explorerSuffix: n.explorerSuffix,
    rpcVar: n.rpcVar, keypairVar: n.keypairVar,
    /** The server's RPC for this network (secret). */
    rpcUrl: () => secret(n.rpcVar),
    /** True when this server has an RPC secret for the network. */
    configured: () => { try { secret(n.rpcVar); return true; } catch { return false; } },
    /** This network's fee payer / custodial signer (secret, JSON array of 64 bytes). */
    keypairJson: () => secret(n.keypairVar),
    explorerTx: (sig) => `https://explorer.solana.com/tx/${sig}${n.explorerSuffix}`,
    explorerAddress: (addr) => `https://explorer.solana.com/address/${addr}${n.explorerSuffix}`,
    solscanTx: (sig) => `https://solscan.io/tx/${sig}${n.explorerSuffix}`,
    solscanAccount: (addr) => `https://solscan.io/account/${addr}${n.explorerSuffix}`,
    /** What a browser may know: no secrets. */
    public: Object.freeze({
      network, label: n.label, test: n.test, rpc: n.browserRpc,
      explorer_suffix: n.explorerSuffix, program_ids: n.programIds,
    }),
  });
}

/** A network by name (staff choice, org default): chainFor without a row. */
export const chainForNetwork = (network, env) => chainFor({ blockchain_url: network }, env);

/**
 * The network of a shipment by its on-chain address. A shipment April Gate has
 * no row for is looked for on mainnet (`known: false`), never on both.
 */
export async function chainForShipmentId(db, shipmentId, env) {
  const row = db
    ? await db.prepare("SELECT blockchain_url FROM shipments WHERE shipment_id = ?").bind(String(shipmentId)).first()
    : null;
  return { known: !!row, chain: chainFor(row || { blockchain_url: UNKNOWN_SHIPMENT_NETWORK }, env) };
}

/** The browser-safe chain of a row, or null when its network is unknown. */
export function publicChainOf(row) {
  try { return chainFor(row).public; } catch { return null; }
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
