/**
 * April Gate — which chain a shipment lives on.
 * Cloudflare Pages Function.  Route: GET /api/chain/locate?address=<shipment address>
 *
 * Public (the verify page needs it before reading the chain). Returns only the
 * shipment's blockchain_url and how to name it, nothing else from the row.
 * The chain is where the shipment was created, so old devnet demos keep
 * verifying on devnet after new shipments move to mainnet. An address April
 * Gate has no row for is assumed to be on devnet (every shipment before
 * mainnet was), with `known: false`.
 */
import { blockchainUrlOf, chainOf } from "../../../public/shared/solana-programs.js";

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export async function onRequestGet({ request, env }) {
  const address = new URL(request.url).searchParams.get("address") || "";
  if (!BASE58_ADDRESS.test(address)) return json({ ok: false, error: "Not a valid address." }, 400);
  let row = null;
  try {
    if (env.WAITLIST_DB) {
      row = await env.WAITLIST_DB.prepare("SELECT blockchain_url FROM shipments WHERE shipment_id = ?").bind(address).first();
    }
  } catch (err) {
    console.error("locate lookup failed:", err && err.message);
    return json({ ok: false, error: "Could not look up the shipment's chain." }, 502);
  }
  const blockchain_url = blockchainUrlOf(row);
  const c = chainOf(blockchain_url);
  return json({ ok: true, known: !!row, blockchain_url,
    label: c ? c.label : blockchain_url, explorer_suffix: c ? c.explorerSuffix : "" });
}
