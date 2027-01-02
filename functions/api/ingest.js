/**
 * April Gate — temperature telemetry ingest.
 * Cloudflare Pages Function.  Route: POST /api/ingest
 * Device-facing format: docs/INGEST.md (keep it in sync with this file).
 *
 * Write endpoint for devices / the local gateway. Requires a shared secret
 * header so the public can't spam readings.
 *
 * Bindings / secrets:
 *   D1 binding  WAITLIST_DB  -> readings table (see schema/readings.sql)
 *   secret      INGEST_KEY   -> must match the X-Ingest-Key request header
 *
 * Body: { "v":1, "device_id":"pico-01", "device_serial":"0123d7acbc34a9f9ee00…",
 *         "shipment_id":"<base58 shipment PDA>", "proof_count":42,
 *         "timestamp":"2026-07-24T14:32:05Z", "temp_c_centi":2537 }
 *
 * ── TEMPERATURE UNITS ──────────────────────────────────────────────────────
 * The device MUST declare its scale. Two accepted forms, both stored as
 * canonical degrees Celsius with ingest_v = 2:
 *
 *   { "temp_c_centi": 2537 }          -> 25.37 °C   (integer centi-Celsius)
 *   { "temp_c": 25.37, "unit": "C" }  -> 25.37 °C   (float degrees)
 *
 * A bare `temp_c`/`temp` with no `unit` is the LEGACY shape current firmware
 * sends: an integer that is really centi-Celsius but is labelled as degrees.
 * We store that value VERBATIM and mark the row ingest_v = 1 so readers know
 * the scale — we never guess at the magnitude. The response carries a
 * `warning` telling the device to declare its units.
 *
 * `device_serial` is the ATECC608 serial as lowercase hex — the same bytes the
 * program stores in DeviceRegistry.device_id. It is what joins a reading to its
 * on-chain DeviceAssignment. The human `device_id` is a display label only.
 *
 * ── GPS ────────────────────────────────────────────────────────────────────
 * Optional `gps` object, e.g. { "fix": true, "lat": 40.71, "lon": -74.0, ... }
 * or { "fix": false, "reason": "timeout" }. Not validated or interpreted yet:
 * stored verbatim as JSON text in readings.gps_json (see gpsJson below).
 *
 * ── SENSOR FAULTS ──────────────────────────────────────────────────────────
 * A reading is recorded as a fault (sensor_ok = 0, temp_c = NULL) when either:
 *   • the device sends `sensor_ok: false`, or
 *   • the temperature is outside PLAUSIBLE_C — firmware signals a failed read
 *     with a sentinel value (observed: -100000, i.e. -1000 °C).
 * The row is still stored. A gap in a cold-chain record is evidence and must be
 * visible; inventing a temperature to fill it would misrepresent the shipment.
 *
 * ── BATTERY STATUS ─────────────────────────────────────────────────────────
 * Optional `device_status` array, one entry per device that reported this round:
 *   { "device_serial": "288485385e74", "battery_pct": 64, "battery_mv": 3870,
 *     "charging": false, "status_at": 1798000000 }
 * Latest value only, in device_status (schema/device_status.sql): dashboard
 * status, never on-chain or in compliance. An invalid entry, or one for a
 * device with no readings on this shipment, is dropped and logged; the reading
 * and the other entries are still accepted. Older status_at never overwrites a
 * newer stored value. Without an entry for the uploading device, its top-level
 * battery fields are used, timed at receipt (ownStatusEntry).
 */

import { resolveCell } from "../../server/cell-location.js";

const JSON_HEADERS = { "Content-Type": "application/json" };
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

function str(v, max = 200) {
  return typeof v === "string" ? v.slice(0, max) : null;
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function int(v) {
  return typeof v === "number" && Number.isInteger(v) ? v : null;
}
/** Lowercase hex, no 0x, even length. Anything else is not a device serial. */
function hex(v, max = 64) {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase().replace(/^0x/, "");
  return /^[0-9a-f]+$/.test(s) && s.length % 2 === 0 && s.length <= max ? s : null;
}

/**
 * The device's `gps` object as JSON text, or null when absent or not an object.
 * Oversized values are dropped rather than truncated (truncated JSON is junk).
 */
const GPS_MAX_CHARS = 1024;
export function gpsJson(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const s = JSON.stringify(v);
  return s.length <= GPS_MAX_CHARS ? s : null;
}

/**
 * The serving LTE cell (cellular readings only), validated, or null. A
 * malformed cell is dropped, never a 400: a bad location hint must not cost a
 * temperature. An identity, not coordinates.
 */
export function cellOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const inRange = (x, lo, hi) => Number.isInteger(x) && x >= lo && x <= hi;
  if (!inRange(v.mcc, 1, 999) || !inRange(v.mnc, 0, 999) || !inRange(v.tac, 0, 65535) ||
      !inRange(v.cell_id, 1, 268435455)) return null;
  if (v.rsrp !== undefined && v.rsrp !== null && !inRange(v.rsrp, -160, 0)) return null;
  if (v.rat !== undefined && v.rat !== null && !(typeof v.rat === "string" && v.rat.length <= 24)) return null;
  return { mcc: v.mcc, mnc: v.mnc, tac: v.tac, cell_id: v.cell_id,
    rat: typeof v.rat === "string" ? v.rat : null, rsrp: Number.isInteger(v.rsrp) ? v.rsrp : null };
}

/**
 * The shipment's location trail (schema/shipment_locations.sql): the same
 * reporter on the same cell as the shipment's latest row extends that row;
 * anything else starts a new one. Never throws: location must not cost a reading.
 */
export async function recordLocation(db, shipmentId, serial, cell) {
  if (!cell || !serial) return false;
  try {
    const last = await db.prepare(
      `SELECT id, device_serial, mcc, mnc, tac, cell_id FROM shipment_locations
        WHERE shipment_id = ? AND source = 'cell' ORDER BY id DESC LIMIT 1`
    ).bind(shipmentId).first();
    const same = last && last.device_serial === serial && last.mcc === cell.mcc && last.mnc === cell.mnc &&
      last.tac === cell.tac && last.cell_id === cell.cell_id;
    if (same) {
      await db.prepare(
        `UPDATE shipment_locations SET last_seen_at = datetime('now'), samples = samples + 1,
           rsrp = ?, rat = COALESCE(?, rat) WHERE id = ?`
      ).bind(cell.rsrp, cell.rat, last.id).run();
    } else {
      await db.prepare(
        `INSERT INTO shipment_locations (shipment_id, device_serial, source, mcc, mnc, tac, cell_id, rat, rsrp,
           first_seen_at, last_seen_at, samples)
         VALUES (?, ?, 'cell', ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 1)`
      ).bind(shipmentId, serial, cell.mcc, cell.mnc, cell.tac, cell.cell_id, cell.rat, cell.rsrp).run();
    }
    return true;
  } catch (err) {
    console.error("[ingest] shipment_locations write failed:", err && err.message);
    return false;
  }
}

/** { reset_reason, uptime_s } as JSON text, or null when absent or malformed. */
const BOOT_MAX_CHARS = 256;
export function bootJson(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (!(typeof v.reset_reason === "string" && v.reset_reason.length > 0 && v.reset_reason.length <= 32)) return null;
  if (!(Number.isInteger(v.uptime_s) && v.uptime_s >= 0)) return null;
  const s = JSON.stringify(v);
  return s.length <= BOOT_MAX_CHARS ? s : null;
}

// Widest band any real cold-chain sensor can report. The DS18B20 spans
// -55..+125 °C; the margin leaves room for other parts without ever admitting a
// sentinel like -1000 °C.
const PLAUSIBLE_C = { min: -80, max: 150 };

/**
 * Resolve the reading's temperature to (value, ingest_v) per the unit contract
 * documented at the top of this file. Returns null when no usable value was
 * supplied, or an { error } when the payload is self-contradictory.
 */
function resolveTemp(data) {
  const centi = num(data.temp_c_centi);
  const plain = num(data.temp_c) ?? num(data.temp);
  const unit = str(data.unit, 8);

  if (centi !== null && plain !== null) {
    return { error: "Send either temp_c_centi or temp_c, not both." };
  }
  // Explicit centi-Celsius -> canonical degrees.
  if (centi !== null) return { temp_c: centi / 100, ingest_v: 2 };

  if (plain === null) {
    return { error: "A temperature is required (temp_c_centi, or temp_c with unit)." };
  }
  // Explicit unit declaration.
  if (unit) {
    const u = unit.toUpperCase();
    if (u === "C" || u === "°C") return { temp_c: plain, ingest_v: 2 };
    if (u === "CENTI_C" || u === "CC") return { temp_c: plain / 100, ingest_v: 2 };
    return { error: `Unsupported unit "${unit}". Use "C" or "centi_C".` };
  }
  // Legacy: undeclared scale. Store verbatim, flag the row, warn the device.
  return {
    temp_c: plain,
    ingest_v: 1,
    warning:
      "temp_c was sent without a `unit`; stored as legacy centi-Celsius " +
      "(ingest_v=1). Send `temp_c_centi` (integer) or `temp_c` + `unit:\"C\"`.",
  };
}

// ── battery status ───────────────────────────────────────────────────────────
const STATUS_MAX_ENTRIES = 32;
const STATUS_FUTURE_SEC = 5 * 60;

/**
 * One `device_status` entry → { value } or { error }. Unknown fields are left
 * out by the firmware (never 255 / 0), so each is optional, but an entry must
 * carry at least one of them and a valid status_at.
 */
export function validateDeviceStatus(e, nowSec) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return { error: "not an object" };
  const serial = hex(e.device_serial);
  if (!serial) return { error: "device_serial missing or not hex" };
  const at = e.status_at;
  if (!Number.isInteger(at) || at <= 0) return { serial, error: "status_at must be unix seconds" };
  if (at > nowSec + STATUS_FUTURE_SEC) return { serial, error: "status_at is in the future" };
  const has = (k) => e[k] !== undefined && e[k] !== null;
  if (has("battery_pct") && !(Number.isInteger(e.battery_pct) && e.battery_pct >= 0 && e.battery_pct <= 100)) {
    return { serial, error: "battery_pct must be an integer 0-100" };
  }
  if (has("battery_mv") && !(Number.isInteger(e.battery_mv) && e.battery_mv >= 0 && e.battery_mv <= 6000)) {
    return { serial, error: "battery_mv must be an integer 0-6000" };
  }
  if (has("charging") && typeof e.charging !== "boolean") return { serial, error: "charging must be true or false" };
  if (!has("battery_pct") && !has("battery_mv") && !has("charging") && typeof e.usb_power !== "boolean") {
    return { serial, error: "no battery fields" };
  }
  return { value: {
    serial,
    battery_pct: has("battery_pct") ? e.battery_pct : null,
    battery_mv: has("battery_mv") ? e.battery_mv : null,
    charging: has("charging") ? (e.charging ? 1 : 0) : null,
    ...chargeFields(e),
    status_at: at,
  } };
}

/**
 * Why a plugged-in device is not charging (docs/INGEST.md "Not charging").
 * Display only. Each field is optional and a malformed one is left out on its
 * own, never costing the entry.
 */
const CHARGE_CODE = /^[a-z][a-z0-9_]{0,31}$/;
export function chargeFields(e) {
  const code = (v) => (typeof v === "string" && CHARGE_CODE.test(v) ? v : null);
  const startsAt = typeof e.charge_starts_at === "string" && e.charge_starts_at.length <= 40 &&
    !isNaN(Date.parse(e.charge_starts_at)) ? e.charge_starts_at : null;
  const t = e.battery_temp_c;
  return {
    usb_power: typeof e.usb_power === "boolean" ? (e.usb_power ? 1 : 0) : null,
    charge_hold: code(e.charge_hold),
    charge_starts_at: startsAt,
    charge_rule: code(e.charge_rule),
    battery_temp_c: typeof t === "number" && isFinite(t) && t >= -60 && t <= 120 ? Math.round(t * 10) / 10 : null,
  };
}
const CHARGE_KEYS = ["usb_power", "charge_hold", "charge_starts_at", "charge_rule", "battery_temp_c"];

/**
 * The uploading device's own battery from the top-level fields the gateway
 * sends with every reading (`battery_pct`, `battery_mv`, `charging`), timed at
 * receipt. Used when `device_status` has no entry for that device, e.g. before
 * the gateway has the chain clock, so the card shows the battery from the very
 * first upload. Unknowns (255 / 0) are left out like in device_status.
 */
export function ownStatusEntry(data, serial, nowSec) {
  if (!serial) return null;
  const e = { device_serial: serial, status_at: nowSec };
  if (Number.isInteger(data.battery_pct) && data.battery_pct !== 255) e.battery_pct = data.battery_pct;
  if (Number.isInteger(data.battery_mv) && data.battery_mv > 0) e.battery_mv = data.battery_mv;
  if (typeof data.charging === "boolean") e.charging = data.charging;
  for (const k of CHARGE_KEYS) if (data[k] !== undefined && data[k] !== null) e[k] = data[k];
  return Object.keys(e).length > 2 ? e : null;
}

/** One validated entry → device_status. Before schema/device_status_charge.sql, the battery fields only. */
async function upsertStatus(db, shipmentId, s) {
  for (const extra of [CHARGE_KEYS, []]) {
    const cols = ["battery_pct", "battery_mv", "charging", ...extra];
    try {
      await db.prepare(
        `INSERT INTO device_status (shipment_id, device_serial, ${cols.join(", ")}, battery_at, updated_at)
         VALUES (?, ?, ${cols.map(() => "?").join(", ")}, ?, datetime('now'))
         ON CONFLICT (shipment_id, device_serial) DO UPDATE SET
           ${cols.map((c) => c + " = excluded." + c).join(", ")},
           battery_at = excluded.battery_at, updated_at = excluded.updated_at
         WHERE excluded.battery_at > device_status.battery_at`
      ).bind(shipmentId, s.serial, ...cols.map((c) => s[c]), s.status_at).run();
      return;
    } catch (err) {
      if (!extra.length || !/no column named|no such column|has no column/i.test(String(err && err.message))) throw err;
    }
  }
}

/**
 * Store the newest status of each entry whose device has readings on this
 * shipment (the same binding readings carry). Returns { accepted, dropped }.
 * Never throws: battery status must not cost a reading.
 */
export async function applyDeviceStatus(db, shipmentId, list, nowSec) {
  const out = { accepted: 0, dropped: 0 };
  if (list === undefined || list === null) return out;
  const drop = (serial, reason) => {
    out.dropped++;
    console.warn(`[ingest] device_status dropped for ${shipmentId} / ${serial || "?"}: ${reason}`);
  };
  if (!Array.isArray(list)) { drop(null, "device_status is not an array"); return out; }
  const entries = list.slice(0, STATUS_MAX_ENTRIES);
  for (let i = STATUS_MAX_ENTRIES; i < list.length; i++) drop(null, "more than " + STATUS_MAX_ENTRIES + " entries");
  try {
    const ship = await db.prepare("SELECT 1 AS x FROM shipments WHERE shipment_id = ?").bind(shipmentId).first();
    if (!ship) { entries.forEach(() => drop(null, "unknown shipment")); return out; }
    for (const e of entries) {
      const v = validateDeviceStatus(e, nowSec);
      if (v.error) { drop(v.serial, v.error); continue; }
      const s = v.value;
      const member = await db.prepare(
        "SELECT 1 AS x FROM readings WHERE shipment_id = ? AND device_serial = ? LIMIT 1"
      ).bind(shipmentId, s.serial).first();
      if (!member) { drop(s.serial, "device has no readings on this shipment"); continue; }
      await upsertStatus(db, shipmentId, s);
      out.accepted++;
    }
  } catch (err) {
    console.error("[ingest] device_status write failed:", err && err.message);
  }
  return out;
}

/**
 * Every authenticated upload exactly as received, with the status returned
 * (schema/ingest_log.sql). Internal only: no page or API reads it. Never
 * throws: logging must not cost a reading.
 */
const LOG_MAX_CHARS = 65536;
export async function logIngest(env, raw, status, request) {
  if (!env.WAITLIST_DB) return;
  try {
    let shipment = null, serial = null;
    try { const d = JSON.parse(raw); shipment = str(d.shipment_id, 120); serial = hex(d.device_serial ?? d.device_id_hex); } catch { /* unreadable: body kept as is */ }
    await env.WAITLIST_DB.prepare(
      `INSERT INTO ingest_log (shipment_id, device_serial, status, body, truncated, source_ip)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(shipment, serial, status, raw.slice(0, LOG_MAX_CHARS), raw.length > LOG_MAX_CHARS ? 1 : 0,
           request.headers.get("CF-Connecting-IP") || "").run();
  } catch (err) {
    console.error("[ingest] ingest_log write failed:", err && err.message);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  // Auth: constant header check (missing key config => always 401). Unauthenticated
  // requests are not logged: they are not ours.
  const provided = request.headers.get("X-Ingest-Key") || "";
  if (!env.INGEST_KEY || provided !== env.INGEST_KEY) {
    return json({ ok: false, error: "Unauthorized." }, 401);
  }
  const raw = await request.text();
  const res = await ingest(context, raw);
  await logIngest(env, raw, res.status, request);
  return res;
}

async function ingest({ request, env, waitUntil }, raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "Invalid JSON body." }, 400);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return json({ ok: false, error: "Invalid JSON body." }, 400);
  }

  const shipmentId = str(data.shipment_id, 120);
  if (!shipmentId) {
    return json({ ok: false, error: "shipment_id is required." }, 400);
  }
  // A device that reports its own sensor as failed is taken at its word: the
  // row is stored as a fault and no temperature is required or believed.
  const declaredFault = data.sensor_ok === false;

  let temp;
  if (declaredFault) {
    temp = { temp_c: null, ingest_v: 2, sensor_ok: 0, warning: "Device reported sensor_ok:false. Stored as a sensor fault, no temperature recorded." };
  } else {
    temp = resolveTemp(data);
    if (temp.error) {
      return json({ ok: false, error: temp.error }, 400);
    }
    // A sentinel slipped through with sensor_ok unset (or true). Treat an
    // impossible temperature as the failed read it is rather than storing it.
    var asDegrees = temp.ingest_v >= 2 ? temp.temp_c : temp.temp_c / 100;
    if (asDegrees < PLAUSIBLE_C.min || asDegrees > PLAUSIBLE_C.max) {
      temp = {
        temp_c: null,
        ingest_v: temp.ingest_v,
        sensor_ok: 0,
        warning: "Temperature " + asDegrees + " °C is outside the plausible range (" +
          PLAUSIBLE_C.min + ".." + PLAUSIBLE_C.max + " °C); stored as a sensor fault.",
      };
    } else {
      temp.sensor_ok = 1;
    }
  }

  const row = {
    shipment_id:   shipmentId,
    device_id:     str(data.device_id, 120),
    device_serial: hex(data.device_serial ?? data.device_id_hex),
    proof_count:   int(data.proof_count),
    timestamp:     str(data.timestamp, 40),
    temp_c:        temp.temp_c,
    ingest_v:      temp.ingest_v,
    sensor_ok:     temp.sensor_ok,
    gps_json:      gpsJson(data.gps),
    boot_json:     bootJson(data.boot),
    // Only a JSON true counts: "yes", 1 or false are "not critical", never a 400.
    battery_critical: data.battery_critical === true ? 1 : null,
    source_ip:     request.headers.get("CF-Connecting-IP") || "",
  };

  if (!env.WAITLIST_DB) {
    console.error("WAITLIST_DB binding is not configured.");
    return json({ ok: false, error: "Storage not configured." }, 500);
  }

  // The device's identity key as our registry has it right now (never from the
  // upload): ties this reading to the on-chain device even if the board is
  // re-provisioned later (schema/readings_device_identity.sql).
  let identityPub = null;
  if (row.device_serial) {
    try {
      const reg = await env.WAITLIST_DB.prepare("SELECT identity_pub FROM device_identity WHERE serial = ?")
        .bind(row.device_serial).first();
      identityPub = reg ? reg.identity_pub : null;
    } catch (err) { console.error("[ingest] identity lookup failed:", err && err.message); }
  }

  // Newest schema first; older column sets let this code run before its
  // migration (schema/readings_battery_critical.sql, readings_boot.sql,
  // readings_device_identity.sql) without losing the reading.
  const base = { shipment_id: row.shipment_id, device_id: row.device_id, device_serial: row.device_serial,
    proof_count: row.proof_count, timestamp: row.timestamp, temp_c: row.temp_c, ingest_v: row.ingest_v,
    sensor_ok: row.sensor_ok, gps_json: row.gps_json, source_ip: row.source_ip };
  const withKey = { ...base, device_identity_pub: identityPub };
  const full = { ...withKey, boot_json: row.boot_json };
  const critical = { ...full, battery_critical: row.battery_critical };
  const sets = [critical, full, withKey, base];
  try {
    for (const [n, cols] of sets.entries()) {
      const names = Object.keys(cols);
      try {
        await env.WAITLIST_DB.prepare(
          `INSERT INTO readings (${names.join(", ")}, received_at)
           VALUES (${names.map(() => "?").join(", ")}, datetime('now'))`
        ).bind(...Object.values(cols)).run();
        break;
      } catch (err) {
        if (n === sets.length - 1 || !/no column named|no such column|has no column/i.test(String(err && err.message))) throw err;
      }
    }
  } catch (err) {
    console.error("D1 insert (readings) failed:", err && err.message);
    return json({ ok: false, error: "Could not store reading." }, 500);
  }

  // After the reading: the device that sent it now has a row on this shipment.
  const nowSec = Math.floor(Date.now() / 1000);
  let statusList = data.device_status;
  const own = ownStatusEntry(data, row.device_serial, nowSec);
  if (own) {
    const listed = Array.isArray(statusList) ? statusList.find((e) => e && hex(e.device_serial) === row.device_serial) : null;
    if (!listed) statusList = (Array.isArray(statusList) ? statusList : []).concat([own]);
    else if (CHARGE_KEYS.every((k) => listed[k] === undefined)) {
      // The gateway's not-charging fields travel with its top-level battery fields.
      const fill = {};
      for (const k of CHARGE_KEYS) if (own[k] !== undefined) fill[k] = own[k];
      statusList = statusList.map((e) => (e === listed ? { ...e, ...fill } : e));
    }
  }
  const status = await applyDeviceStatus(env.WAITLIST_DB, shipmentId, statusList, nowSec);

  // Where the shipment is: the serving cell joins its location trail (never the
  // reading row), and the cell's approximate position is looked up once, after
  // the response, so a slow provider never slows or fails ingest.
  const cell = cellOf(data.cell);
  if (cell && await recordLocation(env.WAITLIST_DB, shipmentId, row.device_serial, cell) && typeof waitUntil === "function") {
    waitUntil(resolveCell(env, cell));
  }

  const body = { ok: true };
  if (temp.warning) body.warning = temp.warning;
  if (statusList !== undefined) body.device_status = status;
  return json(body);
}

export async function onRequestGet() {
  return json({ ok: false, error: "Method not allowed." }, 405);
}
