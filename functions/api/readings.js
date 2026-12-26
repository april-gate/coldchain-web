/**
 * April Gate — telemetry read endpoint (dashboard polls this).
 * Cloudflare Pages Function.  Route: GET /api/readings?shipment_id=<id>&limit=<n>[&order=asc][&after_id=<n>]
 *
 * Newest first by default. `order=asc` returns the oldest rows first — the
 * verify page uses it to find a shipment's first reading, compliant or not.
 *
 * Signed-in operators only, and only for their own organization's shipments
 * (functions/api/_middleware.js + server/org-data.js). The public verify page
 * uses /api/monitoring instead, which returns only first/last reading times.
 * Returns ONLY reading fields, plus `device_status` (each device's latest
 * battery, schema/device_status.sql), never LOI or any other table's data.
 *
 * `ingest_v` travels with every row so the caller knows the temperature scale:
 * 1 = temp_c is legacy centi-Celsius, 2 = temp_c is degrees Celsius. Callers
 * must not assume a scale (see schema/readings_v2.sql).
 *
 * `sensor_ok` = 0 marks a reading where the device reported a failed sensor;
 * its `temp_c` is NULL. Such rows are real events and are returned, but callers
 * must exclude them from temperature maths (see schema/readings_v3.sql).
 *
 * Bindings:
 *   D1 binding  WAITLIST_DB  -> readings table
 */

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

import { resolveCell } from "../../server/cell-location.js";
import { listReadings, listDeviceStatus, listLatestCell, listRoute, ownedShipment } from "../../server/org-data.js";

/** Signed-in only, and only for this organization's shipments (public verify uses /api/monitoring). */
const ROUTE_LOOKUPS_PER_LOAD = 5;

export async function onRequestGet({ request, env, data, waitUntil }) {
  const params = new URL(request.url).searchParams;
  const shipmentId = params.get("shipment_id");
  if (!shipmentId) {
    return json({ ok: false, error: "shipment_id is required." }, 400);
  }
  // Per-shipment dashboards want the whole run, not a 200-row tail: five
  // devices at a 5-minute interval make ~1,440 rows a day.
  const requested = parseInt(params.get("limit"), 10);
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 10000) : 200;
  // after_id: incremental polling — only rows newer than the caller's newest.
  const after = parseInt(params.get("after_id"), 10);
  const afterId = Number.isInteger(after) && after > 0 ? after : 0;
  const order = params.get("order") === "asc" ? "ASC" : "DESC";
  if (!env.WAITLIST_DB) {
    console.error("WAITLIST_DB binding is not configured.");
    return json({ ok: false, error: "Storage not configured." }, 500);
  }

  try {
    // Reading rows never carry GPS or the cell (they reveal where a monitor is).
    if (!(await ownedShipment(env.WAITLIST_DB, data.auth, shipmentId))) return json({ ok: false, error: "Shipment not found." }, 404);
    const results = await listReadings(env.WAITLIST_DB, data.auth, shipmentId, { order, limit, afterId });

    // Latest battery per device (dashboard Devices card). A missing table (not
    // migrated yet) must not break the readings themselves.
    let deviceStatus = [];
    try { deviceStatus = await listDeviceStatus(env.WAITLIST_DB, data.auth, shipmentId); }
    catch (err) { console.error("D1 select (device_status) failed:", err && err.message); }

    const body = { ok: true, shipment_id: shipmentId, count: results.length, readings: results, device_status: deviceStatus };
    // Latest serving cell + its approximate position per device, only for
    // roles allowed to see location (never the viewer role, whose login is
    // public). A cell not looked up yet is resolved after the response.
    if (data.auth.can && data.auth.can.location) {
      try {
        body.device_cell = await listLatestCell(env.WAITLIST_DB, data.auth, shipmentId);
        if (typeof waitUntil === "function") {
          for (const c of body.device_cell) if (c.located === null) waitUntil(resolveCell(env, c.cell));
        }
      } catch (err) { console.error("D1 select (cell) failed:", err && err.message); body.device_cell = []; }
      try {
        const { route, unresolved } = await listRoute(env.WAITLIST_DB, data.auth, shipmentId);
        body.route = route;
        // Earlier cells never looked up (e.g. before the key was set): a few
        // per page load, after the response, so the free quota is never at risk.
        if (typeof waitUntil === "function") {
          const seen = new Set(body.device_cell.map((c) => [c.cell.mcc, c.cell.mnc, c.cell.tac, c.cell.cell_id].join("/")));
          for (const cell of unresolved) {
            const k = [cell.mcc, cell.mnc, cell.tac, cell.cell_id].join("/");
            if (seen.has(k)) continue;
            seen.add(k);
            if (seen.size > body.device_cell.length + ROUTE_LOOKUPS_PER_LOAD) break;
            waitUntil(resolveCell(env, cell));
          }
        }
      } catch (err) { console.error("D1 select (route) failed:", err && err.message); body.route = []; }
    }
    return json(body);
  } catch (err) {
    console.error("D1 select (readings) failed:", err && err.message);
    return json({ ok: false, error: "Could not read telemetry." }, 500);
  }
}
