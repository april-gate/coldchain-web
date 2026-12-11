/**
 * April Gate — device identity lookup (V3 Bluetooth link, W2).
 * Cloudflare Pages Function.  Route: GET /api/devices/identity?serial=<hex>
 *   → { serial, identity_pub } or 404.
 *
 * Public data: the device's P-256 identity PUBLIC key, used by the
 * device-setup page to check that a discovered device is genuine.
 * Read-only by design; registration is staff-only
 * (scripts/register-device-identity.mjs), never through the API.
 */
const HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const SERIAL = /^[0-9a-f]{4,64}$/;

export async function onRequestGet({ request, env }) {
  const serial = (new URL(request.url).searchParams.get("serial") || "").toLowerCase();
  if (!SERIAL.test(serial)) return json({ error: "Invalid serial." }, 400);
  if (!env.WAITLIST_DB) return json({ error: "Storage not configured." }, 500);
  try {
    const row = await env.WAITLIST_DB.prepare(
      "SELECT serial, identity_pub FROM device_identity WHERE serial = ?"
    ).bind(serial).first();
    if (!row) return json({ error: "Unknown device." }, 404);
    return json({ serial: row.serial, identity_pub: row.identity_pub });
  } catch (err) {
    console.error("D1 select (device_identity) failed:", err && err.message);
    return json({ error: "Could not read the device registry." }, 500);
  }
}
