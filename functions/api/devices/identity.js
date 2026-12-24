/**
 * April Gate — device identity registry (V3 Bluetooth link, W2).
 * Cloudflare Pages Function.  Route: /api/devices/identity
 *
 * GET  ?serial=<hex>  → { serial, identity_pub, previous_identity_pubs } or 404. Public data: the
 *      device-setup page uses it to check that a discovered device is genuine.
 *
 * POST → register a device. Called by the provisioning station
 *      (coldchain-firmware provision.py, via scripts/provisioning/register_device.py) right after it reads the device's
 *      AG-IDENTITY line. Format and the signed message: docs/DEVICE_REGISTRATION.md.
 *
 *      Authorized ONLY by an Ed25519 signature from April Gate's provisioning
 *      authority: the `provisioning_authority` stored in the device_registry
 *      program's Config account on Solana (read from the chain on every call,
 *      never from a copy). That is the same key the program requires for
 *      add_devices. No shared secret.
 *
 *      A device is registered once, whatever network its gateway is later
 *      provisioned for, so the signature is accepted from the provisioning
 *      authority of any network this server has an RPC for (mainnet first,
 *      then devnet), each read through chainFor. A network without its secret
 *      is skipped; with none configured the route answers 503.
 *
 *      Same serial + same keys → ok (safe to re-run). Different keys → 409
 *      unless `replace: true` is signed in. TESTING ONLY: replacement exists
 *      while hand-built boards get erase-flashed; it must be removed before
 *      production manufacturing.
 */
import { PublicKey } from "@solana/web3.js";
import { NETWORKS, chainForNetwork } from "../../../public/shared/solana-programs.js";

const HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const SERIAL = /^[0-9a-f]{4,64}$/;
const DEVICE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const HEX32 = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{128}$/;
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export const MAX_SKEW_MS = 5 * 60 * 1000;
export const REGISTER_DOMAIN = "AG-REGISTER-V1";
const CONFIG_DISCRIMINATOR = [155, 12, 170, 224, 30, 250, 204, 130];

const fromHex = (h) => Uint8Array.from(h.match(/../g).map((b) => parseInt(b, 16)));
const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

/**
 * The exact bytes the provisioning authority signs:
 * "AG-REGISTER-V1" 0 serial 0 device_id 0 identity_pub 0 device_key 0 ts 0 ("1"|"0")
 * All fields as the ASCII strings sent in the request.
 */
export function registrationMessage({ serial, device_id, identity_pub, device_key, ts, replace }) {
  const parts = [REGISTER_DOMAIN, serial, device_id, identity_pub, device_key, ts, replace ? "1" : "0"];
  return new TextEncoder().encode(parts.join("\0"));
}

/** Validate a POST body. Returns { value } or { error }. */
export function parseRegistration(b) {
  if (!b || typeof b !== "object") return { error: "Body must be a JSON object." };
  const v = {
    serial: typeof b.serial === "string" ? b.serial : "",
    device_id: typeof b.device_id === "string" ? b.device_id : "",
    identity_pub: typeof b.identity_pub === "string" ? b.identity_pub : "",
    device_key: typeof b.device_key === "string" ? b.device_key : "",
    ts: typeof b.ts === "string" ? b.ts : "",
    replace: b.replace === true,
    signature: typeof b.signature === "string" ? b.signature : "",
  };
  if (!SERIAL.test(v.serial)) return { error: "serial must be lowercase hex." };
  if (!DEVICE_ID.test(v.device_id)) return { error: "device_id has unexpected characters." };
  if (!B64URL.test(v.identity_pub)) return { error: "identity_pub must be base64url." };
  if (!HEX32.test(v.device_key)) return { error: "device_key must be 32 bytes, lowercase hex." };
  if (!TS.test(v.ts)) return { error: "ts must be ISO-8601 UTC, e.g. 2026-12-13T03:10:00Z." };
  if (!HEX64.test(v.signature)) return { error: "signature must be 64 bytes, lowercase hex." };
  return { value: v };
}

async function validP256(b64url) {
  let raw;
  try { raw = fromB64url(b64url); } catch { return false; }
  if (raw.length !== 65 || raw[0] !== 0x04) return false;
  try {
    await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return true;
  } catch { return false; }
}

export async function verifyEd25519(pubkey32, sig64, message) {
  try {
    const key = await crypto.subtle.importKey("raw", pubkey32, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig64, message);
  } catch { return false; }
}

/** The provisioning authority from the program's Config account on one network (a chainFor result). */
export async function provisioningAuthority(chain) {
  const rpcUrl = chain.rpcUrl();
  const programId = new PublicKey(chain.programId);
  const [config] = PublicKey.findProgramAddressSync([new TextEncoder().encode("config")], programId);
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo",
      params: [config.toBase58(), { encoding: "base64", commitment: "confirmed" }] }),
  });
  const out = await res.json();
  const acct = out && out.result && out.result.value;
  if (!acct) throw new Error("Config account not found (" + JSON.stringify(out && out.error || res.status) + ", " + config.toBase58() + ")");
  if (acct.owner !== programId.toBase58()) throw new Error("Config account has the wrong owner");
  const data = Uint8Array.from(atob(acct.data[0]), (c) => c.charCodeAt(0));
  if (data.length < 40 || CONFIG_DISCRIMINATOR.some((b, i) => data[i] !== b)) throw new Error("Not a Config account");
  return data.slice(8, 40);
}

export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body." }, 400); }
  const parsed = parseRegistration(body);
  if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
  const r = parsed.value;

  if (Math.abs(Date.now() - Date.parse(r.ts)) > MAX_SKEW_MS) {
    return json({ ok: false, error: "ts is more than 5 minutes from server time. Check the station's clock." }, 400);
  }
  if (!(await validP256(r.identity_pub))) {
    return json({ ok: false, error: "identity_pub is not a 65-byte uncompressed P-256 point." }, 400);
  }

  // Mainnet first: production devices. Devnet: April Gate's test boards.
  const networks = [...NETWORKS].sort((a, b) => (a === "mainnet" ? -1 : b === "mainnet" ? 1 : 0));
  let authority = null, network = null, readable = 0;
  for (const name of networks) {
    const chain = chainForNetwork(name, env);
    if (!chain.configured()) continue;
    let key;
    try { key = await provisioningAuthority(chain); readable++; }
    catch (err) { console.error(`[register] Config read failed on ${name}:`, err && err.message); continue; }
    if (await verifyEd25519(key, fromHex(r.signature), registrationMessage(r))) { authority = key; network = name; break; }
  }
  if (!authority && !readable) {
    return json({ ok: false, error: "Could not read the provisioning authority from Solana. Try again." }, 503);
  }
  if (!authority) {
    return json({ ok: false, error: "Signature is not from April Gate's provisioning authority." }, 401);
  }

  if (!env.WAITLIST_DB) return json({ ok: false, error: "Storage not configured." }, 500);
  const by = "authority:" + network + ":" + toHex(authority).slice(0, 16);
  try {
    const existing = await env.WAITLIST_DB.prepare(
      "SELECT identity_pub, device_key FROM device_identity WHERE serial = ?"
    ).bind(r.serial).first();
    if (existing && existing.identity_pub === r.identity_pub && existing.device_key === r.device_key) {
      return json({ ok: true, serial: r.serial, status: "unchanged" });
    }
    if (existing && !r.replace) {
      return json({ ok: false, error: "This serial is already registered with different keys. " +
        "Set replace: true (testing only) if the board was erase-flashed." }, 409);
    }
    await env.WAITLIST_DB.prepare(
      `INSERT INTO device_identity (serial, identity_pub, device_key, device_id, registered_by, registered_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(serial) DO UPDATE SET identity_pub=excluded.identity_pub, device_key=excluded.device_key,
         device_id=excluded.device_id, registered_by=excluded.registered_by, registered_at=excluded.registered_at`
    ).bind(r.serial, r.identity_pub, r.device_key, r.device_id, by).run();
    return json({ ok: true, serial: r.serial, status: existing ? "replaced" : "registered",
      name: "AG-" + r.serial.slice(-4).toUpperCase() });
  } catch (err) {
    console.error("D1 write (device_identity) failed:", err && err.message);
    return json({ ok: false, error: "Could not write the device registry." }, 500);
  }
}

export async function onRequestGet({ request, env }) {
  const serial = (new URL(request.url).searchParams.get("serial") || "").toLowerCase();
  if (!SERIAL.test(serial)) return json({ error: "Invalid serial." }, 400);
  if (!env.WAITLIST_DB) return json({ error: "Storage not configured." }, 500);
  try {
    const row = await env.WAITLIST_DB.prepare(
      "SELECT serial, identity_pub FROM device_identity WHERE serial = ?"
    ).bind(serial).first();
    if (!row) return json({ error: "Unknown device." }, 404);
    // Keys this serial had before an erase-flash re-registration: shipments
    // created then still carry them on-chain (schema/device_identity_history.sql).
    let previous = [];
    try {
      const { results } = await env.WAITLIST_DB.prepare(
        "SELECT identity_pub FROM device_identity_history WHERE serial = ? AND identity_pub <> ? ORDER BY replaced_at DESC"
      ).bind(serial, row.identity_pub).all();
      previous = results.map((x) => x.identity_pub);
    } catch (err) {
      console.error("D1 select (device_identity_history) failed:", err && err.message);
    }
    return json({ serial: row.serial, identity_pub: row.identity_pub, previous_identity_pubs: previous });
  } catch (err) {
    console.error("D1 select (device_identity) failed:", err && err.message);
    return json({ error: "Could not read the device registry." }, 500);
  }
}
