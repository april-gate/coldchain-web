/**
 * April Gate — Operator Portal: create a shipment.
 * Cloudflare Pages Function.  Route: POST /api/shipments/create
 *
 * Signs and sends a Solana `create_shipment` transaction with the CUSTODIAL
 * keypair of the shipment's network (Wrangler secret), then stores the
 * human-readable metadata in D1 keyed by the on-chain shipment PDA.
 *
 * Network (decideNetwork): the organization's default_network, unless a
 * `staff` user sends `network` ("devnet" | "mainnet"). Anyone else who sends
 * `network` gets 403. Stored once in shipments.blockchain_url, never changed.
 * Every staff override is written to the audit log. The network is NOT part of
 * the canonical config: a config anchored on devnet simply won't verify on
 * mainnet.
 *
 * On-chain (device_registry, CURRENT_PROGRAM_ID in public/shared/solana-programs.js):
 *   create_shipment(nonce: [u8;32], manifest_commitment: [u8;32], expected_device_count: u8)
 *   accounts: [shipment (PDA, init), authority (signer+payer), system_program]
 *   PDA seeds: ["shipment", authority, nonce]
 * New shipments go to the current program; the row records which (program_id),
 * so shipments on the legacy program keep reading from it.
 * The instruction is hand-rolled (see createShipmentData) rather than
 * via the Anchor client, which pulls Node-only APIs the Workers runtime lacks.
 * web3.js is used only for offline tx assembly/signing; RPC is raw fetch.
 *
 * manifest_commitment is sha256 of the canonical configuration document — see
 * public/shared/shipment-config.js. The whole document is committed, including
 * the shipment_id itself, so every field is tamper-evident and a document
 * cannot be presented for a different shipment. The document is stored in D1 as
 * config_json and handed to the recipient; the chain holds only the 32 bytes.
 *
 * Bindings / secrets:
 *   D1 binding  WAITLIST_DB               -> shipments table (schema/shipments.sql
 *                                             + schema/shipments_v2.sql + shipments_v3.sql)
 *   secrets     DEVNET_URL / MAINNET_URL  -> RPC for that network (chainFor)
 *               APRILGATE_DEVNET_KEYPAIR / APRILGATE_MAINNET_KEYPAIR
 *                                         -> fee payer per network, JSON array of 64 bytes
 *
 * Deployment types (config v3.0): "shipment" and "long_term_monitoring" share
 * this route; type-specific rules live in public/shared/deployment-options.js.
 * Private provisioning (operator contact) goes to deployment_private and is
 * never part of the anchored config. WiFi is never accepted or stored here.
 */

import {
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  CONFIG_VERSION_FOR,
  DEFAULT_TIER,
  configCommitment,
} from "../../../public/shared/shipment-config.js";
import {
  ESTIMATED_DURATIONS,
  validateDeploymentFields,
  validatePrivateProvisioning,
} from "../../../public/shared/deployment-options.js";
import {
  MAX_DEVICES,
  createShipmentData,
  chainForNetwork,
  isNetwork,
} from "../../../public/shared/solana-programs.js";
import { savePrivateProvisioning } from "../../../server/private-provisioning.js";
import { orgOf } from "../../../server/org-data.js";
import { audit } from "../../../server/auth/audit.js";
import {
  containsPrivateKey,
  parseProvisioningPublicKey,
} from "../../../public/shared/provisioning.js";

const SYSTEM_PROGRAM_ID = new PublicKey("11111111111111111111111111111111");
// Public RPCs block Cloudflare's edge IPs, so the network's keyed endpoint
// (DEVNET_URL / MAINNET_URL) is required, with that network's custodial wallet.
// Mainnet keys are never used for devnet and vice versa: both come from the
// same chainFor record.

const JSON_HEADERS = { "Content-Type": "application/json" };
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

function clean(v, max = 500) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
function toHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function rpc(rpcUrl, method, params) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch {
    // Name the host (never the query: it may carry the provider's API key).
    let host = "?"; try { host = new URL(rpcUrl).host; } catch {}
    throw new Error(`${method}: RPC ${host} answered HTTP ${res.status}, not JSON: ${text.slice(0, 80).trim()}`);
  }
  if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

/**
 * The network a new shipment goes to. → { network, override } or { status, error }.
 *   staff + `network` in the request → that network (must be devnet/mainnet)
 *   anyone else sending `network`    → 403, never silently ignored
 *   otherwise                        → the organization's default_network
 */
export async function decideNetwork(db, auth, data) {
  const sent = data && Object.prototype.hasOwnProperty.call(data, "network") && data.network !== undefined;
  const staff = Array.isArray(auth.roles) && auth.roles.includes("staff");
  if (sent) {
    if (!staff) return { status: 403, error: "Only April Gate staff can choose the network." };
    if (!isNetwork(data.network)) return { status: 400, error: 'network must be "devnet" or "mainnet".' };
    return { network: data.network, override: true };
  }
  let row;
  try {
    row = await db.prepare("SELECT default_network FROM organizations WHERE id = ?").bind(orgOf(auth)).first();
  } catch (err) {
    console.error("[create] default_network lookup failed:", err && err.message);
    return { status: 500, error: "Could not read this organization's network." };
  }
  if (!row || !isNetwork(row.default_network)) {
    return { status: 500, error: "This organization has no valid default network." };
  }
  return { network: row.default_network, override: false };
}

export async function onRequestPost({ request, env, data: ctxData }) {
  // Signed-in (functions/api/_middleware.js); the role must allow creating
  // deployments in this organization. Checked BEFORE anything touches the chain.
  const auth = ctxData && ctxData.auth;
  if (!auth || !auth.can.writeDeployments) {
    return json({ ok: false, error: auth && auth.orgStatus === "demo"
      ? "The demo account is read-only."
      : "Your role can't create deployments in this organization." }, 403);
  }
  const orgId = orgOf(auth);
  let data, raw;
  try {
    raw = await request.text();
    data = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "Invalid JSON body." }, 200);
  }
  // A provisioning PRIVATE key must never reach April Gate. Refuse the whole
  // request rather than risk storing or logging it anywhere.
  if (containsPrivateKey(raw)) {
    return json({ ok: false, error: "Never send the private provisioning key. Only its public key is needed." }, 200);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return json({ ok: false, error: "Invalid JSON body." }, 200);
  }
  if (!env.WAITLIST_DB) {
    return json({ ok: false, error: "Storage not configured." }, 200);
  }

  // ── Network: decided by the server before anything is validated or anchored. ──
  const decided = await decideNetwork(env.WAITLIST_DB, auth, data);
  // 5xx bodies get replaced by Cloudflare's error page (see below), so those go out as 200.
  if (decided.error) return json({ ok: false, error: decided.error }, decided.status >= 500 ? 200 : decided.status);
  const network = decided.network;
  const CHAIN = chainForNetwork(network, env);
  const PROGRAM_ID = new PublicKey(CHAIN.programId);

  // ── Deployment type (config v3.0). Validation is enforced here, server-side;
  //    the form mirrors it. ──
  const type = clean(data.type, 30) || "shipment";
  const isMonitor = type === "long_term_monitoring";
  const v3 = validateDeploymentFields(type, data);
  if (!v3.ok) return json({ ok: false, error: v3.error }, 200);

  // ── Private provisioning: validated now (before anything is anchored), stored
  //    separately, NEVER put in the config, its hash, logs or any response. ──
  const priv = validatePrivateProvisioning(type, data.private_provisioning);
  if (!priv.ok) return json({ ok: false, error: priv.error }, 200);

  // ── Provisioning key (monitors only, config v3.1): the org's PUBLIC key,
  //    committed in the config so the device knows who may set its WiFi.
  //    Shipment devices have no provisioning key. ──
  let provisioningKey = null;
  if (isMonitor) {
    provisioningKey = clean(data.provisioning_key, 64);
    try { parseProvisioningPublicKey(provisioningKey); }
    catch { return json({ ok: false, error: "Generate a provisioning key before creating the monitor." }, 200); }
  } else if (data.provisioning_key) {
    return json({ ok: false, error: "Shipments have no provisioning key." }, 200);
  }

  // ── Validate mandatory fields (mirror the client) ──
  const name = clean(data.name, 100);
  if (!name) return json({ ok: false, error: (isMonitor ? "Monitor" : "Shipment") + " name is required." }, 200);
  // Essential is the only tier offered; the form lists Assured and Fortified
  // as coming soon (disabled). April Gate sets the compliance rule per tier
  // (Essential: every device must respond and be compliant); the rule itself
  // is not a config field. A missing tier means Essential.
  const tier = clean(data.tier, 20) || DEFAULT_TIER;
  if (tier !== DEFAULT_TIER) return json({ ok: false, error: "Tier must be Essential." }, 200);
  const tempMin = data.temp_c_min == null || data.temp_c_min === "" ? null : Number(data.temp_c_min);
  const tempMax = data.temp_c_max == null || data.temp_c_max === "" ? null : Number(data.temp_c_max);
  if (tempMin === null || tempMax === null || Number.isNaN(tempMin) || Number.isNaN(tempMax)) {
    return json({ ok: false, error: "A valid temperature range (°C) is required." }, 200);
  }
  if (tempMin > tempMax) {
    return json({ ok: false, error: "Temperature min cannot exceed max." }, 200);
  }
  // Display preference only, never part of the config: temperatures arrive and
  // are anchored in °C whatever the person typed in.
  const tempDisplayUnit = data.temp_display_unit === "F" ? "F" : "C";
  const numDevices = parseInt(data.num_devices, 10);
  // Sanity bounds. These values are committed permanently, so a typo'd 100000
  // is worth rejecting at the door rather than anchoring forever.
  // The program sizes the shipment account for exactly this many devices.
  if (!Number.isInteger(numDevices) || numDevices < 1 || numDevices > MAX_DEVICES) {
    return json({ ok: false, error: `Number of devices must be between 1 and ${MAX_DEVICES}.` }, 200);
  }
  // Legacy duration_days column (NOT NULL): the shipment's duration bucket in
  // days, 0 for an open-ended monitor. The anchored config carries the bucket.
  const durationDays = isMonitor
    ? 0
    : ESTIMATED_DURATIONS.find((d) => d.value === v3.fields.estimated_duration).days;

  // Monitors have a single location, kept in `origin` for the legacy columns.
  const origin = isMonitor ? v3.fields.deployment_location : clean(data.origin, 200);
  const destination = isMonitor ? "" : clean(data.destination, 200);
  const notes = clean(data.notes, 2000);

  // ── Optional traceability (FSMA 204) fields, config v2.0 ──
  // Anchored like every other config field. Ship-from / ship-to are origin and
  // destination. Ship date and actual location will come from device
  // timestamps and GPS in the cellular build — not collected here.
  // TODO(per-client): there is no per-client field customization yet; when it
  // exists, gate this section per client.
  // Shipments only: a monitor is not a shipping event.
  const traceabilityLotCode = isMonitor ? "" : clean(data.traceability_lot_code, 100);
  const product = isMonitor ? "" : clean(data.product, 200);
  const quantityUnit = isMonitor ? "" : clean(data.quantity_unit, 30);
  let quantity = null;
  if (!isMonitor && data.quantity != null && String(data.quantity).trim() !== "") {
    quantity = Number(data.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return json({ ok: false, error: "Quantity must be a positive number." }, 200);
    }
  }

  // This network's wallet and RPC, both from its chainFor record.
  let keypairJson, rpcUrl;
  try {
    keypairJson = CHAIN.keypairJson();
    rpcUrl = CHAIN.rpcUrl();
  } catch (err) {
    return json({ ok: false, network, error: err.message }, 200);
  }

  // ── Build the on-chain shipment ──

  let shipmentId, signature, nonce, commitment, authorityB58, configJson;
  let step = "start";
  try {
    console.log("[create] step: load keypair");
    step = "load-keypair";
    const secret = Uint8Array.from(JSON.parse(keypairJson));
    const authority = Keypair.fromSecretKey(secret);
    authorityB58 = authority.publicKey.toBase58();
    console.log("[create] authority", authorityB58);

    // nonce: 32 unguessable bytes.
    nonce = crypto.getRandomValues(new Uint8Array(32));

    // The PDA must be derived BEFORE the commitment, because the configuration
    // document names the shipment it describes and is hashed with that field in
    // it. No circularity: the address depends only on authority + nonce, both
    // known here; the commitment is merely an argument to create_shipment.
    console.log("[create] step: derive PDA");
    step = "derive-pda";
    const [shipmentPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("shipment"), authority.publicKey.toBuffer(), Buffer.from(nonce)],
      PROGRAM_ID
    );
    shipmentId = shipmentPda.toBase58();
    console.log("[create] pda", shipmentId);

    // One artifact serves both purposes: this exact object is hashed into
    // manifest_commitment AND handed to the recipient, so the committed terms
    // and the disclosed terms cannot drift apart.
    step = "commitment";
    // Field order here is cosmetic; the shared module fixes the hashed order.
    // Private provisioning is deliberately absent.
    const config = {
      version: CONFIG_VERSION_FOR[type],
      type,
      shipment_id: shipmentId,
      name, tier,
      temp_c_min: tempMin, temp_c_max: tempMax,
      num_devices: numDevices,
      reading_interval_min: v3.fields.reading_interval_min,
      anchor_cadence: v3.fields.anchor_cadence,
      ...(isMonitor
        ? {
            deployment_location: v3.fields.deployment_location,
            mobility: v3.fields.mobility,
            gps_policy: v3.fields.gps_policy,
            provisioning_key: provisioningKey,
          }
        : { estimated_duration: v3.fields.estimated_duration, origin, destination }),
      notes,
    };
    // Blank optional fields are left out of the stored document too, so the
    // JSON handed to the recipient matches its canonical form.
    if (traceabilityLotCode) config.traceability_lot_code = traceabilityLotCode;
    if (product) config.product = product;
    if (quantity !== null) config.quantity = quantity;
    if (quantityUnit) config.quantity_unit = quantityUnit;
    commitment = await configCommitment(config); // Uint8Array(32)
    configJson = JSON.stringify(config);
    console.log("[create] commitment", toHex(commitment));

    // instruction data = discriminator ‖ nonce ‖ manifest_commitment ‖ expected_device_count
    const ixData = createShipmentData(nonce, commitment, numDevices);

    const ix = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: shipmentPda, isSigner: false, isWritable: true },
        { pubkey: authority.publicKey, isSigner: true, isWritable: true },
        { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: Buffer.from(ixData),
    });

    console.log("[create] step: getLatestBlockhash");
    step = "blockhash";
    const { blockhash } = (await rpc(rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }])).value;
    const tx = new Transaction();
    tx.add(ix);
    tx.feePayer = authority.publicKey;
    tx.recentBlockhash = blockhash;

    console.log("[create] step: sign");
    step = "sign";
    tx.sign(authority); // tweetnacl (pure JS)

    console.log("[create] step: serialize + send");
    step = "send";
    const rawB64 = Buffer.from(tx.serialize()).toString("base64");
    signature = await rpc(rpcUrl, "sendTransaction", [
      rawB64,
      { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" },
    ]);
    console.log("[create] sent", signature);
  } catch (err) {
    // Surface the real Solana/RPC error — the operator needs to see it.
    // NOTE: status 200 on purpose. Cloudflare replaces a 5xx *body* with its own
    // HTML error page, which would hide this JSON from the client. The client
    // keys off `ok`, not the HTTP status.
    console.error("create_shipment failed at step", step, ":", err && err.message);
    return json({
      ok: false,
      step,
      error: `On-chain create_shipment failed (${step}): ` + (err && err.message ? err.message : String(err)),
      network,
      shipment: { name, tier, temp_c_min: tempMin, temp_c_max: tempMax, num_devices: numDevices, duration_days: durationDays, origin, destination, notes },
    }, 200);
  }

  // ── Store metadata (keyed by the PDA). Chain write already succeeded; a
  //    metadata failure shouldn't hide a real shipment_id from the operator. ──
  try {
    // temp_display_unit goes in only once schema/shipments_temp_display_unit.sql has run.
    const insert = (unit) => env.WAITLIST_DB.prepare(
      `INSERT INTO shipments
         (shipment_id, name, tier, temp_c_min, temp_c_max, num_devices, duration_days,
          origin, destination, notes, nonce_hex, manifest_commitment_hex, create_sig,
          authority, config_json, config_version, type, program_id, org_id, network, blockchain_url,
          ${unit ? "temp_display_unit, " : ""}created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${unit ? "?, " : ""}datetime('now'))`
    )
      .bind(
        shipmentId, name, tier, tempMin, tempMax, numDevices, durationDays,
        origin, destination, notes, toHex(nonce), toHex(commitment), signature,
        authorityB58, configJson, CONFIG_VERSION_FOR[type], type, CHAIN.programId, orgId, network, network,
        ...(unit ? [unit] : [])
      )
      .run();
    try { await insert(tempDisplayUnit); }
    catch (err) {
      if (!/no column named|no such column|has no column/i.test(String(err && err.message))) throw err;
      await insert(null);
    }
  } catch (err) {
    console.error("D1 insert (shipments) failed:", err && err.message);
    return json({
      ok: true,
      warning: "Shipment created on-chain but metadata was not saved: " + (err && err.message),
      shipment_id: shipmentId,
      solscan_url: CHAIN.solscanTx(signature),
      network,
      blockchain_url: network,
    });
  }

  // ── Private provisioning, stored apart from the config. Never echoed back:
  //    the error message names the step only, never the values. ──
  try {
    const op = priv.operator;
    if (op.name || op.email || op.phone) await savePrivateProvisioning(env.WAITLIST_DB, shipmentId, priv, orgId);
  } catch (err) {
    console.error("D1 insert (deployment_private) failed:", err && err.name);
    return json({
      ok: true,
      warning: "Deployment created on-chain, but its operator info was not saved.",
      shipment_id: shipmentId,
      solscan_url: CHAIN.solscanTx(signature),
      network,
      blockchain_url: network,
    });
  }

  await audit(env, auth, "create_deployment", shipmentId, { type, tier, num_devices: numDevices, network, network_override: decided.override });
  // Staff chose the network explicitly: its own audit entry (who, org, shipment, network).
  if (decided.override) await audit(env, auth, "network_override", shipmentId, { network });
  return json({
    ok: true,
    shipment_id: shipmentId,
    solscan_url: CHAIN.solscanTx(signature),
    network,
    blockchain_url: network,
  });
}

export async function onRequestGet() {
  return json({ ok: false, error: "Method not allowed." }, 405);
}
