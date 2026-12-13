/**
 * April Gate — Operator Portal: list shipments.
 * Cloudflare Pages Function.  Route: GET /api/shipments/list
 *
 * Returns the off-chain shipment metadata rows (newest first) for the portal
 * list. Metadata only — the on-chain state is read per-shipment on the detail
 * page.
 */

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

import { listShipments } from "../../../server/org-data.js";

/** This organization's deployments only (auth from functions/api/_middleware.js). */
export async function onRequestGet({ env, data }) {
  if (!env.WAITLIST_DB) {
    return json({ ok: false, error: "Storage not configured." }, 500);
  }
  try {
    const results = await listShipments(env.WAITLIST_DB, data.auth, 200);
    return json({ ok: true, count: results.length, shipments: results });
  } catch (err) {
    console.error("D1 select (shipments list) failed:", err && err.message);
    return json({ ok: false, error: "Could not list shipments." }, 500);
  }
}
