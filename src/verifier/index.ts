import { PublicKey } from "@solana/web3.js";
import { Connection } from "@solana/web3.js";
import {
  makeReadOnlyProgram, fetchShipment, fetchHistory, decodeProofs, owningProgram, CURRENT_PROGRAM_ID, absoluteRpc,
} from "./solana";
import { recomputeChain, recomputeChainOptionA, bytesEqual, toHex } from "./chainHash";
import { shipmentPda } from "./pdas";

/**
 * THE verdict module. This is the only surface the website (or a phone/desktop
 * app, or a CLI) needs to call. Everything behind it — RPC access, decoding,
 * hash-chain replay — is an implementation detail that can be swapped (e.g. for
 * the Rust/WASM core) without touching callers.
 */

export type VerdictStatus = "VALID" | "TAMPERED" | "NOT_FOUND" | "ERROR";

/**
 * One round's result. The devices submit each proof to Solana themselves with
 * the round's facts: NR (devices that responded), NC (devices compliant) and
 * an integrity flag. The result comes from applying the compliance rule
 * April Gate sets per tier (n_min; Essential: n_min = every device; the tier is
 * committed in the shipment's config)
 * to those facts — nothing here or on April Gate's backend changes them.
 *
 *   compliant       NR >= n_min, NC = NR, no integrity event      (5/5, 5 compliant)
 *   excursion       NR >= n_min, NC < NR: excursion or device fault (5/5, 4 compliant)
 *   device_missing  NR < n_min: a device didn't report             (4 of 5)
 *   integrity       a device reported an integrity event (tamper or moved)
 *   anchored        legacy program: no counts on-chain. That firmware anchored
 *                   compliant readings only, so these stand as compliant.
 */
export type ProofVerdict = "compliant" | "excursion" | "device_missing" | "integrity" | "anchored";

export interface ProofRecord {
  sequence: number;
  time: number | null; // device reading time (Option A) or block time (legacy), unix seconds
  blockTime: number | null;
  device?: string; // base58 key of the submitting device (Option A)
  reporting?: number;
  agreeing?: number;
  integrity?: number; // 0/1; absent on proofs made before the flag existed
  verdict: ProofVerdict;
}

/** A device listed on an Option A shipment account (add_devices). */
export interface ShipmentDevice {
  key: string; // base58 device key — the key that signs submit_proofs
  identity: string; // hex, 33-byte compressed P-256 identity key (ATECC608)
  proofCount: number; // proofs this device submitted
}

/**
 * The committed rule applied to one proof (same logic as proofResult() in
 * public/shared/shipment-config.js). `nMin` defaults to every device on the
 * shipment — the Essential rule.
 */
export function classifyProof(
  reporting: number | undefined,
  agreeing: number | undefined,
  expected: number | undefined,
  integrity: number = 0,
  nMin: number | undefined = expected
): ProofVerdict {
  if (reporting == null || agreeing == null || !expected) return "anchored";
  if (integrity) return "integrity";
  if (reporting < (nMin ?? expected)) return "device_missing";
  return agreeing >= reporting ? "compliant" : "excursion";
}

export interface Verdict {
  status: VerdictStatus;
  shipment: string; // PDA, base58
  proofCount: number;
  onChainChainHash?: string; // hex
  recomputedChainHash?: string; // hex
  // Unix seconds of each decoded proof, ascending. The first one is when the
  // shipment actually started being monitored — creation is just provisioning.
  proofTimes?: number[];
  // Unix seconds of every successful tx on the shipment (create, assign, proofs),
  // ascending — lets the page draw coverage without re-reading the chain.
  activityTimes?: number[];
  // Every decoded proof with its device verdict, ascending by sequence.
  proofs?: ProofRecord[];
  // Option A: devices on the shipment per the Shipment account (N in "N/N").
  expectedDevices?: number;
  devices?: ShipmentDevice[];
  program?: "legacy" | "current";
  historySource?: "proxy" | "rpc";
  detail: string; // human-readable, safe to show insurers/lawyers
}

export interface VerifyOptions {
  rpcUrl?: string;
  // Same-origin history proxy (functions/api/chain/history.js), e.g.
  // "/api/chain/history". Falls back to rpcUrl when absent or unavailable.
  historyUrl?: string;
  // n_min for the shipment's tier. Omitted: every device on the shipment must
  // respond (Essential).
  nMin?: number;
}

// No default RPC: the caller passes the shipment's own network (chainFor on the
// server, `chain.rpc` in the browser). Guessing a network could verify against
// the wrong one.

/**
 * Verify a shipment by its PDA (base58). The trust story: we recompute the
 * entire hash chain from genesis over every on-chain proof, then check it
 * matches the chain_hash the program itself stored. A mismatch means the proof
 * history was altered, reordered, or is incomplete.
 */
export async function verifyShipment(
  shipmentAddress: string,
  opts: VerifyOptions = {}
): Promise<Verdict> {
  if (!opts.rpcUrl) throw new Error("rpcUrl is required: the shipment's own network RPC.");
  const rpcUrl = absoluteRpc(opts.rpcUrl);
  let pda: PublicKey;
  try {
    pda = new PublicKey(shipmentAddress);
  } catch {
    return {
      status: "ERROR",
      shipment: shipmentAddress,
      proofCount: 0,
      detail: "Not a valid Solana address.",
    };
  }

  try {
    // Which program owns the account decides the IDL (legacy demos vs Option A).
    const owner = await owningProgram(new Connection(rpcUrl, "confirmed"), pda);
    if (!owner) {
      return {
        status: "NOT_FOUND",
        shipment: pda.toBase58(),
        proofCount: 0,
        detail: "No shipment record found at this address on-chain.",
      };
    }
    const program = makeReadOnlyProgram(rpcUrl, owner);
    const isOptionA = owner === CURRENT_PROGRAM_ID;

    let shipment;
    try {
      shipment = await fetchShipment(program, pda);
    } catch {
      return {
        status: "NOT_FOUND",
        shipment: pda.toBase58(),
        proofCount: 0,
        detail: "No shipment record found at this address on-chain.",
      };
    }

    // AUTHORITATIVE count: the Shipment account's own proof_count (program-owned,
    // cannot be faked). Report THIS so the number is never falsely 0 just because
    // event replay is unavailable.
    const onChainCount = Number(shipment.proofCount);
    const onChain = Uint8Array.from(shipment.chainHash);

    // Anchor decodes i64/u32 as BN; coerce to bigint for the hash math.
    const createdAt = BigInt(shipment.createdAt.toString());
    const acct: any = shipment;
    const expectedDevices: number | undefined = isOptionA
      ? Number(acct.expectedDeviceCount ?? acct.expected_device_count)
      : undefined;
    const devices: ShipmentDevice[] | undefined = isOptionA
      ? ((acct.devices ?? []) as any[]).map((d) => ({
          key: new PublicKey((d.deviceKey ?? d.device_key).toString()).toBase58(),
          identity: toHex(Uint8Array.from(d.identityPubkey ?? d.identity_pubkey)),
          proofCount: Number(d.proofCount ?? d.proof_count),
        }))
      : undefined;
    const shape = { expectedDevices, devices, program: (isOptionA ? "current" : "legacy") as "current" | "legacy" };

    // Best-effort integrity replay: reconstruct the chain from decoded events.
    // May be unavailable if the (public) RPC pruned tx history or events don't
    // decode — in which case the account count above is still authoritative.
    let proofs: ReturnType<typeof decodeProofs> = [];
    let activityTimes: number[] | undefined;
    let historySource: "proxy" | "rpc" | undefined;
    try {
      const history = await fetchHistory(program.provider.connection, pda, opts.historyUrl);
      historySource = history.source;
      activityTimes = history.txs
        .map((t) => t.blockTime)
        .filter((t): t is number => t != null)
        .sort((a, b) => a - b);
      proofs = decodeProofs(program, pda, history.txs);
    } catch {
      proofs = [];
    }

    // Option A folds the submitting device and its timestamp into the chain;
    // an event missing them can't be replayed with that fold.
    if (isOptionA && proofs.some((p) => !p.deviceKey)) proofs = [];

    if (proofs.length > 0) {
      const recomputed = isOptionA
        ? recomputeChainOptionA(
            pda.toBytes(),
            createdAt,
            proofs.map((p) => ({
              commitment: Uint8Array.from(p.commitment),
              sequence: p.sequence,
              deviceKey: p.deviceKey!.toBytes(),
              timestamp: p.timestamp!,
            }))
          )
        : recomputeChain(
            pda.toBytes(),
            createdAt,
            proofs.map((p) => ({
              commitment: Uint8Array.from(p.commitment),
              sequence: p.sequence,
            }))
          );
      const ok = bytesEqual(recomputed, onChain);
      return {
        status: ok ? "VALID" : "TAMPERED",
        shipment: pda.toBase58(),
        proofCount: onChainCount,
        onChainChainHash: toHex(onChain),
        recomputedChainHash: toHex(recomputed),
        proofTimes: proofs
          .map((p) => p.blockTime)
          .filter((t): t is number => t != null)
          .sort((a, b) => a - b),
        proofs: proofs.map((p) => ({
          sequence: Number(p.sequence),
          time: p.timestamp != null ? Number(p.timestamp) : p.blockTime,
          blockTime: p.blockTime,
          device: p.deviceKey?.toBase58(),
          reporting: p.devicesReporting,
          agreeing: p.devicesInAgreement,
          integrity: p.integrityFlag,
          verdict: classifyProof(p.devicesReporting, p.devicesInAgreement, expectedDevices, p.integrityFlag ?? 0, opts.nMin ?? expectedDevices),
        })),
        ...shape,
        activityTimes,
        historySource,
        detail: ok
          ? `Verified. ${onChainCount} proof(s) form an unbroken chain anchored on Solana; the record has not been altered.`
          : `The on-chain chain hash does not match a clean replay of the ${proofs.length} decoded proof(s). This shipment's record may have been altered, reordered, or is incomplete.`,
      };
    }

    // No events decoded, but the account count is authoritative. Don't claim
    // "0 proofs" or "tampered" — report the verified count with a clear caveat.
    if (onChainCount > 0) {
      return {
        status: "VALID",
        shipment: pda.toBase58(),
        proofCount: onChainCount,
        onChainChainHash: toHex(onChain),
        ...shape,
        activityTimes,
        historySource,
        detail: isOptionA
          ? `${onChainCount} proof(s) recorded on-chain — count verified from the ` +
            `program-owned shipment account. The proof events could not be read ` +
            `from transaction history, so the chain could not be replayed.`
          : `${onChainCount} proof(s) recorded on-chain — count verified from the ` +
            `program-owned shipment account. Full integrity replay was unavailable ` +
            `(the proof events could not be read from transaction history; an ` +
            `archival RPC is needed to replay the hash chain).`,
      };
    }

    // Shipment exists but has no proofs yet.
    return {
      status: "VALID",
      shipment: pda.toBase58(),
      proofCount: 0,
      onChainChainHash: toHex(onChain),
      ...shape,
      activityTimes,
      historySource,
      detail: "Shipment found on-chain. No proofs have been anchored to it yet.",
    };
  } catch (e) {
    return {
      status: "ERROR",
      shipment: pda.toBase58(),
      proofCount: 0,
      detail: `Could not reach Solana or decode the record: ${(e as Error).message}`,
    };
  }
}

/** Convenience: derive the shipment PDA then verify, for callers holding (authority, nonce). */
export async function verifyByNonce(
  authority: string,
  nonce: Uint8Array,
  opts: VerifyOptions = {}
): Promise<Verdict> {
  const pda = shipmentPda(new PublicKey(authority), nonce);
  return verifyShipment(pda.toBase58(), opts);
}

export * from "./chainHash";
export * from "./pdas";
