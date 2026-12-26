/**
 * April Gate — resolve a serving LTE cell to an approximate position, once per
 * cell, cached in cell_locations (schema/shipment_locations.sql).
 *
 * Provider: OpenCelliD (free key in secret OPENCELLID_KEY, 1,000 lookups/day,
 * data CC BY-SA 4.0, credited wherever it is shown). The device never holds a
 * location key. Never throws: a slow or failing provider must never affect
 * ingest or the dashboard; callers run this via waitUntil.
 */

export const MISS_RETRY_DAYS = 3;
const PROVIDER = "opencellid";

/** A cell (from ingest or shipment_locations) → its four ids, or null. */
export function cellIds(cell) {
  if (!cell || typeof cell !== "object") return null;
  const { mcc, mnc, tac, cell_id } = cell;
  return [mcc, mnc, tac, cell_id].every(Number.isInteger) ? { mcc, mnc, tac, cell_id } : null;
}

/** OpenCelliD radio for the firmware's `rat` ("LTE CAT-M1" → LTE, "LTE NB-IOT" → NBIOT). */
export function radioOf(rat) {
  return typeof rat === "string" && /nb.?iot/i.test(rat) ? "NBIOT" : "LTE";
}

/**
 * Cached position for a cell, or null when unknown. A cached miss whose retry
 * time has come counts as unknown (looked up again).
 */
export async function cachedCell(db, ids) {
  const row = await db.prepare(
    `SELECT lat, lon, accuracy_m, provider, resolved_at,
            (lat IS NULL AND resolved_at < datetime('now', ?)) AS stale
       FROM cell_locations WHERE mcc = ? AND mnc = ? AND tac = ? AND cell_id = ?`
  ).bind(`-${MISS_RETRY_DAYS} days`, ids.mcc, ids.mnc, ids.tac, ids.cell_id).first();
  return row && !row.stale ? row : null;
}

/**
 * Look the cell up if it isn't cached (or its miss is due a retry) and cache
 * the answer. Returns the cached row, or null when nothing could be learned.
 */
export async function resolveCell(env, cell, fetchImpl = fetch) {
  try {
    const ids = cellIds(cell);
    const db = env.WAITLIST_DB;
    if (!ids || !db) return null;
    const have = await cachedCell(db, ids);
    if (have) return have;
    if (!env.OPENCELLID_KEY) return null;

    const q = new URLSearchParams({ key: env.OPENCELLID_KEY, mcc: ids.mcc, mnc: ids.mnc, lac: ids.tac,
      cellid: ids.cell_id, radio: radioOf(cell.rat), format: "json" });
    const res = await fetchImpl("https://opencellid.org/cell/get?" + q, { headers: { accept: "application/json" } });
    let j = null;
    try { j = await res.json(); } catch { j = null; }
    const hit = j && Number.isFinite(j.lat) && Number.isFinite(j.lon) && !(j.lat === 0 && j.lon === 0);
    // Only a definite "not found" is cached as a miss; key, quota or server
    // errors are not cached, so the next reading tries again.
    const notFound = j && !hit && (j.code === 1 || /not found/i.test(String(j.error || "")));
    if (!hit && !notFound) {
      console.warn(`[cell] lookup failed (HTTP ${res.status}): ${j && (j.error || j.code) || "no JSON"}`);
      return null;
    }
    const acc = hit && Number.isFinite(j.range) && j.range > 0 ? Math.round(j.range) : null;
    await db.prepare(
      `INSERT INTO cell_locations (mcc, mnc, tac, cell_id, lat, lon, accuracy_m, provider, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT (mcc, mnc, tac, cell_id) DO UPDATE SET lat = excluded.lat, lon = excluded.lon,
         accuracy_m = excluded.accuracy_m, provider = excluded.provider, resolved_at = excluded.resolved_at`
    ).bind(ids.mcc, ids.mnc, ids.tac, ids.cell_id, hit ? j.lat : null, hit ? j.lon : null, acc, PROVIDER).run();
    return { lat: hit ? j.lat : null, lon: hit ? j.lon : null, accuracy_m: acc, provider: PROVIDER };
  } catch (err) {
    console.error("[cell] resolve failed:", err && err.message);
    return null;
  }
}
