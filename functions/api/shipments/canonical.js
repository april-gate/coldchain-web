/**
 * April Gate — a deployment's canonical config string (V3 Bluetooth link, W3).
 * Cloudflare Pages Function.  Route: GET /api/shipments/canonical?id=<shipment_id>
 *   → { shipment_id, config_version, type, canonical_config, manifest_commitment_hex }
 *
 * canonical_config is the exact string that was hashed into the manifest
 * commitment (canonicalConfigString of the stored config). Used by
 * provision.py (to load a monitor's config onto its device) and by the
 * device-setup page.
 *
 * TRUST: manifest_commitment_hex here is a CONVENIENCE, NOT A SOURCE OF TRUST.
 * Consumers must compare sha256(canonical_config) with the commitment READ FROM
 * THE ON-CHAIN Shipment account, never with this field or the database: a
 * compromised database could serve a config with an attacker's provisioning key
 * together with a matching fake commitment. Only the chain can't be rewritten.
 *
 * This route still refuses (500) to serve a config that doesn't hash to its
 * stored commitment, so a broken row is never served as if it were consistent.
 * The config holds no private data (that's deployment_private), so the access
 * rule matches /api/shipments/get.
 */
import { canonicalConfigString } from "../../../public/shared/shipment-config.js";

const HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export async function onRequestGet({ request, env }) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ ok: false, error: "id is required." }, 400);
  if (!env.WAITLIST_DB) return json({ ok: false, error: "Storage not configured." }, 500);
  let row;
  try {
    row = await env.WAITLIST_DB.prepare(
      "SELECT shipment_id, type, config_json, config_version, manifest_commitment_hex FROM shipments WHERE shipment_id = ?"
    ).bind(id).first();
  } catch (err) {
    console.error("D1 select (canonical) failed:", err && err.message);
    return json({ ok: false, error: "Could not load the config." }, 500);
  }
  if (!row) return json({ ok: false, error: "Deployment not found." }, 404);
  if (!row.config_json) return json({ ok: false, error: "This deployment has no stored config." }, 404);

  let canonical;
  try { canonical = canonicalConfigString(JSON.parse(row.config_json)); }
  catch { return json({ ok: false, error: "The stored config can't be canonicalized." }, 500); }
  const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  if (!row.manifest_commitment_hex || digest !== row.manifest_commitment_hex.toLowerCase()) {
    console.error("canonical config does not hash to its stored commitment:", id);
    return json({ ok: false, error: "The stored config doesn't match its commitment." }, 500);
  }
  return json({
    shipment_id: row.shipment_id,
    config_version: row.config_version,
    type: row.type,
    canonical_config: canonical,
    manifest_commitment_hex: digest,
  });
}
