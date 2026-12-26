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

export async function listShipments(db, auth, limit = 200) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `SELECT shipment_id, name, tier, temp_c_min, temp_c_max, num_devices,
            duration_days, origin, destination, create_sig, network, created_at, type, config_version, program_id,
            blockchain_url
       FROM shipments WHERE org_id = ? ORDER BY created_at DESC LIMIT ?`
  ).bind(org, limit).all();
  return results;
}

export async function getShipment(db, auth, shipmentId) {
  const org = orgOf(auth);
  return db.prepare(`SELECT ${SHIPMENT_COLUMNS} FROM shipments WHERE shipment_id = ? AND org_id = ?`)
    .bind(String(shipmentId), org).first();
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
  // started (schema/readings_cell_boot_battery.sql). Neither is location:
  // gps_json and cell_json are never selected here. Older column sets keep the
  // dashboard working before a migration.
  for (const extra of [", r.device_identity_pub, r.boot_json", ", r.device_identity_pub", ""]) {
    try { return (await query(extra)).results; }
    catch (err) { if (!extra || !/no such column/i.test(String(err && err.message))) throw err; }
  }
}

/** Latest battery status per device on this shipment, this organization only (schema/device_status.sql). */
export async function listDeviceStatus(db, auth, shipmentId) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `SELECT d.device_serial, d.battery_pct, d.battery_mv, d.charging, d.battery_at
       FROM device_status d JOIN shipments s ON s.shipment_id = d.shipment_id AND s.org_id = ?
      WHERE d.shipment_id = ?`
  ).bind(org, String(shipmentId)).all();
  return results;
}

/**
 * Latest serving cell per device on this shipment, this organization only,
 * with its cached approximate position (schema/cell_locations.sql). Only
 * cellular uploads carry a cell. Callers must check auth.can.location first
 * (never the viewer role). Each: { device_serial, at, rat, rsrp, cell, lat,
 * lon, accuracy_m, located } where located is null while not yet looked up,
 * false for a cached miss.
 */
export async function listLatestCell(db, auth, shipmentId) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `WITH c AS (
       SELECT r.id, r.device_serial, r.timestamp, r.received_at, r.cell_json
         FROM readings r JOIN shipments s ON s.shipment_id = r.shipment_id AND s.org_id = ?
        WHERE r.shipment_id = ? AND r.cell_json IS NOT NULL AND r.device_serial IS NOT NULL),
     latest AS (SELECT * FROM c WHERE id IN (SELECT MAX(id) FROM c GROUP BY device_serial))
     SELECT latest.*, l.lat, l.lon, l.accuracy_m, l.resolved_at AS cached
       FROM latest LEFT JOIN cell_locations l
         ON l.mcc = json_extract(latest.cell_json, '$.mcc') AND l.mnc = json_extract(latest.cell_json, '$.mnc')
        AND l.tac = json_extract(latest.cell_json, '$.tac') AND l.cell_id = json_extract(latest.cell_json, '$.cell_id')`
  ).bind(org, String(shipmentId)).all();
  const out = [];
  for (const r of results) {
    let cell;
    try { cell = JSON.parse(r.cell_json); } catch { continue; }
    out.push({
      device_serial: r.device_serial,
      at: r.timestamp || (r.received_at ? r.received_at.replace(" ", "T") + "Z" : null),
      rat: typeof cell.rat === "string" ? cell.rat : null,
      rsrp: Number.isInteger(cell.rsrp) ? cell.rsrp : null,
      cell: { mcc: cell.mcc, mnc: cell.mnc, tac: cell.tac, cell_id: cell.cell_id },
      lat: r.lat ?? null, lon: r.lon ?? null, accuracy_m: r.accuracy_m ?? null,
      located: r.cached == null ? null : r.lat != null,
    });
  }
  return out;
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
