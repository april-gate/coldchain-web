/**
 * April Gate — which Solana network a shipment lives on.
 * Cloudflare Pages Function.  Route: GET /api/chain/locate?address=<shipment address>
 *
 * Public (the verify page needs it before reading the chain). Returns only the
 * shipment's network and how a browser reads it (public RPC, Explorer suffix),
 * nothing else from the row and never a secret. The network is where the
 * shipment was created (shipments.blockchain_url), so old devnet demos keep
 * verifying on devnet. An address April Gate has no row for is looked for on
 * mainnet, with `known: false`; the page never falls back to the other network.
 */
import { chainForShipmentId } from "../../../public/shared/solana-programs.js";

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export async function onRequestGet({ request, env }) {
  const address = new URL(request.url).searchParams.get("address") || "";
  if (!BASE58_ADDRESS.test(address)) return json({ ok: false, error: "Not a valid address." }, 400);
  let found;
  try {
    found = await chainForShipmentId(env.WAITLIST_DB, address, env);
  } catch (err) {
    console.error("locate lookup failed:", err && err.message);
    return json({ ok: false, error: "Could not look up the shipment's network." }, 502);
  }
  return json({ ok: true, known: found.known, chain: found.chain.public });
}
