/**
 * April Gate — GET /api/monitoring?shipment_id=<PDA>   (PUBLIC)
 *   → { ok, shipment_id, first_received_at, last_received_at }
 *
 * The public verify page shows when device monitoring started and stopped.
 * That's all it gets: two timestamps, no temperatures, devices, GPS or counts.
 * Full readings are behind sign-in (/api/readings).
 */
const HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const PDA = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export async function onRequestGet({ request, env }) {
  const id = new URL(request.url).searchParams.get("shipment_id") || "";
  if (!PDA.test(id)) return json({ ok: false, error: "A shipment ID (Solana address) is required." }, 400);
  if (!env.WAITLIST_DB) return json({ ok: false, error: "Storage not configured." }, 500);
  try {
    const row = await env.WAITLIST_DB.prepare(
      "SELECT MIN(received_at) AS first_received_at, MAX(received_at) AS last_received_at FROM readings WHERE shipment_id = ?"
    ).bind(id).first();
    return json({ ok: true, shipment_id: id, first_received_at: row?.first_received_at || null, last_received_at: row?.last_received_at || null });
  } catch (err) {
    console.error("D1 select (monitoring) failed:", err && err.message);
    return json({ ok: false, error: "Could not read telemetry." }, 500);
  }
}
