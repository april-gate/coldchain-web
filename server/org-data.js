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
  try {
    // device_identity_pub: the key the device had when the reading arrived
    // (schema/readings_device_identity.sql). Public key, not location.
    return (await query(", r.device_identity_pub")).results;
  } catch (err) {
    if (!/no such column/i.test(String(err && err.message))) throw err;
    return (await query("")).results;   // column not added yet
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
 * Latest GPS per device on this shipment, this organization only. Only
 * gateways carry GPS; a device that never sent any has no entry. For each:
 * the newest report (fix or not) and the newest fix. Callers must check
 * auth.can.location first (never the viewer role).
 */
export async function listLatestGps(db, auth, shipmentId) {
  const org = orgOf(auth);
  const { results } = await db.prepare(
    `WITH g AS (
       SELECT r.id, r.device_serial, r.timestamp, r.received_at, r.gps_json,
              json_extract(r.gps_json, '$.fix') AS fix
         FROM readings r JOIN shipments s ON s.shipment_id = r.shipment_id AND s.org_id = ?
        WHERE r.shipment_id = ? AND r.gps_json IS NOT NULL AND r.device_serial IS NOT NULL)
     SELECT 'last' AS kind, g.* FROM g WHERE g.id IN (SELECT MAX(id) FROM g GROUP BY device_serial)
     UNION ALL
     SELECT 'fix' AS kind, g.* FROM g WHERE g.id IN (SELECT MAX(id) FROM g WHERE fix = 1 GROUP BY device_serial)`
  ).bind(org, String(shipmentId)).all();
  const out = {};
  for (const r of results) {
    let gps;
    try { gps = JSON.parse(r.gps_json); } catch { continue; }
    const e = out[r.device_serial] || (out[r.device_serial] = { device_serial: r.device_serial, last: null, last_fix: null });
    const at = r.timestamp || (r.received_at ? r.received_at.replace(" ", "T") + "Z" : null);
    const ageS = Number.isFinite(gps.age_s) && gps.age_s > 0 ? gps.age_s : 0;
    const fixAt = at ? new Date(Date.parse(at) - ageS * 1000).toISOString() : null;
    const point = gps.fix === true && Number.isFinite(gps.lat) && Number.isFinite(gps.lon)
      ? { lat: gps.lat, lon: gps.lon, sats: Number.isFinite(gps.sats) ? gps.sats : null, at: fixAt } : null;
    if (r.kind === "last") e.last = point ? { fix: true, ...point } : { fix: false, reason: typeof gps.reason === "string" ? gps.reason : null, at };
    else if (point) e.last_fix = point;
  }
  return Object.values(out);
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
