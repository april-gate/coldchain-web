/**
 * April Gate — organization-scoped data access.
 *
 * Every function takes the session's `auth` and filters by auth.orgId. A call
 * without an organization throws (OrgScopeError) instead of querying, so no
 * route can read another organization's data by forgetting a WHERE clause.
 * A shipment in another organization looks exactly like one that doesn't
 * exist (null → the route answers 404, never 403), so IDs don't leak.
 *
 * Readings carry no org_id (devices write them with INGEST_KEY, no session);
 * they're reached only through a shipment this organization owns.
 */
export class OrgScopeError extends Error {}

export function orgOf(auth) {
  const id = auth && auth.orgId;
  if (!Number.isInteger(id) || id <= 0) throw new OrgScopeError("Organization scope is required.");
  return id;
}

const SHIPMENT_COLUMNS = `shipment_id, name, tier, temp_c_min, temp_c_max, num_devices,
  duration_days, origin, destination, notes, nonce_hex, manifest_commitment_hex, create_sig,
  authority, config_json, config_version, network, created_at, type, program_id, blockchain_url`;

// temp_display_unit ('C' or 'F') is the shipment's display preference. Until
// schema/shipments_temp_display_unit.sql runs there is no such column: read without it
// and report 'C', which is how every earlier shipment was entered.
async function withTempUnit(run) {
  try { return await run(", temp_display_unit"); }
  catch (err) {
    if (!/no such column/i.test(String(err && err.message))) throw err;
    return run("");
  }
}
const unitOf = (row) => (row ? { ...row, temp_display_unit: row.temp_display_unit === "F" ? "F" : "C" } : row);

export async function listShipments(db, auth, limit = 200) {
  const org = orgOf(auth);
  const { results } = await withTempUnit((unit) => db.prepare(
    `SELECT shipment_id, name, tier, temp_c_min, temp_c_max, num_devices,
            duration_days, origin, destination, create_sig, network, created_at, type, config_version, program_id,
            blockchain_url${unit}
       FROM shipments WHERE org_id = ? ORDER BY created_at DESC LIMIT ?`
  ).bind(org, limit).all());
  return results.map(unitOf);
}

export async function getShipment(db, auth, shipmentId) {
  const org = orgOf(auth);
  return unitOf(await withTempUnit((unit) =>
    db.prepare(`SELECT ${SHIPMENT_COLUMNS}${unit} FROM shipments WHERE shipment_id = ? AND org_id = ?`)
      .bind(String(shipmentId), org).first()));
}

/** Minimal ownership check: { shipment_id, type, blockchain_url } or null. */
export async function ownedShipment(db, auth, shipmentId) {
  const org = orgOf(auth);
  return db.prepare("SELECT shipment_id, type, blockchain_url FROM shipments WHERE shipment_id = ? AND org_id = ?")
    .bind(String(shipmentId), org).first();
}

export async function listReadings(db, auth, shipmentId, { order = "DESC", limit = 100, afterId = 0 } = {}) {
  const org = orgOf(auth);
  const dir = order === "ASC" ? "ASC" : "DESC";
  // afterId: only rows newer than one the caller already has (dashboard polling).
  const query = (extra) => db.prepare(
    `SELECT r.id, r.shipment_id, r.device_id, r.device_serial, r.proof_count, r.timestamp,
            r.temp_c, r.ingest_v, r.sensor_ok, r.received_at${extra}
       FROM readings r JOIN shipments s ON s.shipment_id = r.shipment_id AND s.org_id = ?
      WHERE r.shipment_id = ? AND r.id > ?
      ORDER BY r.id ${dir} LIMIT ?`
  ).bind(org, String(shipmentId), afterId, limit).all();
  // device_identity_pub: the key the device had when the reading arrived
  // (schema/readings_device_identity.sql). boot_json: why/when the board last
  // started (schema/readings_boot.sql). battery_critical: the gateway's last
  // reading before it pauses to save its battery
  // (schema/readings_battery_critical.sql). None of them is location:
  // gps_json is never selected here, and the cell lives in shipment_locations.
  // Older column sets keep the dashboard working before a migration.
  for (const extra of [", r.device_identity_pub, r.boot_json, r.battery_critical",
                       ", r.device_identity_pub, r.boot_json", ", r.device_identity_pub", ""]) {
    try { return (await query(extra)).results; }
    catch (err) { if (!extra || !/no such column/i.test(String(err && err.message))) throw err; }
  }
}

/** Latest battery status per device on this shipment, this organization only (schema/device_status.sql). */
export async function listDeviceStatus(db, auth, shipmentId) {
  const org = orgOf(auth);
  // The not-charging columns (schema/device_status_charge.sql), when the table has them.
  for (const extra of [", d.usb_power, d.charge_hold, d.charge_starts_at, d.charge_rule, d.battery_temp_c", ""]) {
    try {
      const { results } = await db.prepare(
        `SELECT d.device_serial, d.battery_pct, d.battery_mv, d.charging, d.battery_at${extra}
           FROM device_status d JOIN shipments s ON s.shipment_id = d.shipment_id AND s.org_id = ?
          WHERE d.shipment_id = ?`
      ).bind(org, String(shipmentId)).all();
      return results;
    } catch (err) { if (!extra || !/no such column/i.test(String(err && err.message))) throw err; }
  }
}

/**
 * Latest location per reporting device on this shipment, this organization
 * only, from the shipment's location trail (schema/shipment_locations.sql)
 * with the cell's cached approximate position. Callers must check
 * auth.can.location first (never the viewer role). Each: { device_serial, at,
 * rat, rsrp, cell, lat, lon, accuracy_m, located } where located is null while
 * the cell isn't looked up yet, false for a cached miss.
 */
export async function listLatestCell(db, auth, shipmentId) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `SELECT t.device_serial, t.mcc, t.mnc, t.tac, t.cell_id, t.rat, t.rsrp, t.last_seen_at,
            l.lat, l.lon, l.accuracy_m, l.resolved_at AS cached
       FROM shipment_locations t
       JOIN shipments s ON s.shipment_id = t.shipment_id AND s.org_id = ?
       LEFT JOIN cell_locations l ON l.mcc = t.mcc AND l.mnc = t.mnc AND l.tac = t.tac AND l.cell_id = t.cell_id
      WHERE t.shipment_id = ? AND t.source = 'cell'
        AND t.id IN (SELECT MAX(id) FROM shipment_locations WHERE shipment_id = ? AND source = 'cell' GROUP BY device_serial)`
  ).bind(org, String(shipmentId), String(shipmentId)).all();
  return results.map((r) => ({
    device_serial: r.device_serial,
    at: r.last_seen_at ? r.last_seen_at.replace(" ", "T") + "Z" : null,
    rat: r.rat ?? null,
    rsrp: r.rsrp ?? null,
    cell: { mcc: r.mcc, mnc: r.mnc, tac: r.tac, cell_id: r.cell_id, rat: r.rat ?? null },
    lat: r.lat ?? null, lon: r.lon ?? null, accuracy_m: r.accuracy_m ?? null,
    located: r.cached == null ? null : r.lat != null,
  }));
}

/**
 * The shipment's route: every stretch on its location trail, oldest first,
 * with the cell's cached position (null while unknown). Same access rule as
 * listLatestCell (auth.can.location; never the viewer role). Capped at the
 * newest ROUTE_MAX stretches.
 */
const ROUTE_MAX = 500;
export async function listRoute(db, auth, shipmentId) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `SELECT * FROM (
       SELECT t.id, t.first_seen_at, t.last_seen_at, t.samples, t.mcc, t.mnc, t.tac, t.cell_id, t.rat,
              l.lat, l.lon, l.accuracy_m, l.resolved_at AS cached
         FROM shipment_locations t
         JOIN shipments s ON s.shipment_id = t.shipment_id AND s.org_id = ?
         LEFT JOIN cell_locations l ON l.mcc = t.mcc AND l.mnc = t.mnc AND l.tac = t.tac AND l.cell_id = t.cell_id
        WHERE t.shipment_id = ? AND t.source = 'cell'
        ORDER BY t.id DESC LIMIT ?)
     ORDER BY id ASC`
  ).bind(org, String(shipmentId), ROUTE_MAX).all();
  const iso = (t) => (t ? t.replace(" ", "T") + "Z" : null);
  // `unresolved` (server-side only, removed before sending): cells never looked up.
  const route = results.map((r) => ({ from: iso(r.first_seen_at), to: iso(r.last_seen_at), samples: r.samples,
    lat: r.lat ?? null, lon: r.lon ?? null, accuracy_m: r.accuracy_m ?? null }));
  const unresolved = results.filter((r) => r.cached == null)
    .map((r) => ({ mcc: r.mcc, mnc: r.mnc, tac: r.tac, cell_id: r.cell_id, rat: r.rat }));
  return { route, unresolved };
}

/** Reading counts per shipment, this organization only. */
export async function readingSummary(db, auth, limit = 100) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `SELECT r.shipment_id, COUNT(*) AS reading_count, MAX(r.received_at) AS last_seen
       FROM readings r JOIN shipments s ON s.shipment_id = r.shipment_id AND s.org_id = ?
      GROUP BY r.shipment_id ORDER BY last_seen DESC LIMIT ?`
  ).bind(org, limit).all();
  return results;
}

export async function listEvents(db, auth, shipmentId) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `SELECT event, device_id, network_count, actor, created_at FROM deployment_events
      WHERE shipment_id = ? AND org_id = ? ORDER BY created_at DESC, id DESC LIMIT 50`
  ).bind(String(shipmentId), org).all();
  return results;
}

export async function addEvent(db, auth, shipmentId, { event, device_id, network_count, actor }) {
  const org = orgOf(auth);
  await db.prepare(
    `INSERT INTO deployment_events (shipment_id, org_id, event, device_id, network_count, actor, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
  ).bind(String(shipmentId), org, event, device_id, network_count ?? null, actor).run();
}
