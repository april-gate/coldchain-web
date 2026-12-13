/**
 * April Gate — private provisioning storage (server only; not served).
 *
 * Private provisioning = operator contact (name / email / phone). It is NEVER
 * part of the anchored config document, its hash, the chain, or any API
 * response.
 *
 * WiFi credentials are NOT stored here or anywhere server-side, ever. They go
 * only to the device itself (on-site provisioning, not built yet); the server
 * rejects any request that carries them.
 */

/** Upsert the private provisioning row for a deployment. */
export async function savePrivateProvisioning(db, shipmentId, { operator }, orgId) {
  if (!Number.isInteger(orgId) || orgId <= 0) throw new Error("Organization scope is required.");
  await db.prepare(
    `INSERT INTO deployment_private
       (shipment_id, org_id, operator_name, operator_email, operator_phone, updated_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(shipment_id) DO UPDATE SET
       operator_name = excluded.operator_name, operator_email = excluded.operator_email,
       operator_phone = excluded.operator_phone, updated_at = excluded.updated_at
     WHERE deployment_private.org_id = excluded.org_id`
  ).bind(shipmentId, orgId, operator.name || null, operator.email || null, operator.phone || null).run();
}
