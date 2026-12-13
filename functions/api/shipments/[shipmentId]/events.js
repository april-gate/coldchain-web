/**
 * April Gate — a deployment's change log (V3: WiFi changes only).
 * Cloudflare Pages Function.
 *   GET  /api/shipments/<id>/events            → { ok, events: [...] } newest first
 *   POST /api/shipments/<id>/events  { event: "wifi_updated", device_id, network_count? }
 *
 * Records THAT WiFi changed on a device, never WHAT it was set to: the body
 * may carry no SSID, password or key, and the row has no column for one.
 * Monitors only. Signed-in only, this organization's deployments only; POST
 * needs the device-setup permission and is written to the audit log. The actor
 * is the signed-in user's email (or role).
 */
import { ownedShipment, listEvents, addEvent } from "../../../../server/org-data.js";
import { audit } from "../../../../server/auth/audit.js";

const JSON_HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store" };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
const EVENTS = new Set(["wifi_updated"]);
const ALLOWED_KEYS = new Set(["event", "device_id", "network_count"]);
const DEVICE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export async function onRequestGet({ params, env, data }) {
  if (!env.WAITLIST_DB) return json({ ok: false, error: "Storage not configured." }, 500);
  try {
    if (!(await ownedShipment(env.WAITLIST_DB, data.auth, params.shipmentId))) return json({ ok: false, error: "Deployment not found." }, 404);
    const results = await listEvents(env.WAITLIST_DB, data.auth, params.shipmentId);
    return json({ ok: true, events: results });
  } catch (err) {
    console.error("D1 select (deployment_events) failed:", err && err.message);
    return json({ ok: false, error: "Could not load the change log." }, 500);
  }
}

export async function onRequestPost({ params, request, env, data }) {
  if (!env.WAITLIST_DB) return json({ ok: false, error: "Storage not configured." }, 500);
  const auth = data.auth;
  if (!auth.can.deviceSetup) return json({ ok: false, error: "Your role can't change devices in this organization." }, 403);
  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body." }, 400); }
  if (!body || typeof body !== "object" || Object.keys(body).some((k) => !ALLOWED_KEYS.has(k))) {
    // Refuse rather than drop: a client sending WiFi values here is a bug to surface.
    return json({ ok: false, error: "Only an event name, a device ID and a network count are accepted." }, 400);
  }
  if (!EVENTS.has(body.event)) return json({ ok: false, error: "Unknown event." }, 400);
  if (typeof body.device_id !== "string" || !DEVICE_ID.test(body.device_id)) {
    return json({ ok: false, error: "Invalid device ID." }, 400);
  }
  const count = body.network_count;
  if (count != null && !(Number.isInteger(count) && count >= 0 && count <= 4)) {
    return json({ ok: false, error: "Invalid network count." }, 400);
  }
  try {
    const row = await ownedShipment(env.WAITLIST_DB, auth, params.shipmentId);
    if (!row) return json({ ok: false, error: "Deployment not found." }, 404);
    if (row.type !== "long_term_monitoring") return json({ ok: false, error: "Only monitors have WiFi." }, 400);
    const actor = (auth.email || auth.role || "operator").slice(0, 120);
    await addEvent(env.WAITLIST_DB, auth, params.shipmentId, { event: body.event, device_id: body.device_id, network_count: count, actor });
    await audit(env, auth, "device_event", params.shipmentId, { event: body.event, device_id: body.device_id, network_count: count ?? null });
    return json({ ok: true });
  } catch (err) {
    console.error("D1 insert (deployment_events) failed:", err && err.message);
    return json({ ok: false, error: "Could not record the change." }, 500);
  }
}
