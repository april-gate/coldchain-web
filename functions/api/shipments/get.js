/**
 * April Gate — Operator Portal: one shipment's metadata.
 * Cloudflare Pages Function.  Route: GET /api/shipments/get?id=<shipment_id>
 *
 * Off-chain metadata, plus `chain`: the browser-safe view of the shipment's
 * network (label, public RPC, Explorer suffix, test flag) from chainFor. The
 * detail page and dashboard read the shipment account from that RPC. `chain`
 * is null for a row whose network isn't known (never guessed).
 */

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

import { getShipment } from "../../../server/org-data.js";
import { publicChainOf } from "../../../public/shared/solana-programs.js";

/** One deployment of this organization; another organization's is "not found". */
export async function onRequestGet({ request, env, data }) {
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ ok: false, error: "id is required." }, 400);
  if (!env.WAITLIST_DB) return json({ ok: false, error: "Storage not configured." }, 500);

  try {
    const row = await getShipment(env.WAITLIST_DB, data.auth, id);

    if (!row) return json({ ok: false, error: "Shipment not found." }, 404);
    return json({ ok: true, shipment: { ...row, chain: publicChainOf(row) } });
  } catch (err) {
    console.error("D1 select (shipment get) failed:", err && err.message);
    return json({ ok: false, error: "Could not load shipment." }, 500);
  }
}
