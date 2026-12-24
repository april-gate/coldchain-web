// Battery status: ingest → device_status (latest only) → dashboard card.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost, validateDeviceStatus } from "../functions/api/ingest.js";
import { onRequestGet as readingsGet } from "../functions/api/readings.js";
import { batteryView } from "../public/shared/battery-status.js";

const KEY = "test-ingest-key";
const GW = "288485385e74", FEATHER = "aabbccddeeff", OTHER_ORG_DEV = "0102030405ff";

/** node:sqlite behind the slice of the D1 API the routes use. */
function d1(db) {
  return {
    prepare(sql) {
      let args = [];
      const st = {
        bind(...a) { args = a; return st; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; },
        async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
      };
      return st;
    },
  };
}

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shipments (shipment_id TEXT PRIMARY KEY, org_id INTEGER, name TEXT, type TEXT, blockchain_url TEXT);
           CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, device_id TEXT,
             device_serial TEXT, proof_count INTEGER, timestamp TEXT, temp_c REAL, ingest_v INTEGER,
             sensor_ok INTEGER, gps_json TEXT, received_at TEXT, source_ip TEXT);`);
  db.exec(readFileSync("schema/device_status.sql", "utf8"));
  db.exec(readFileSync("schema/device_status.sql", "utf8"));   // idempotent
  db.exec(`INSERT INTO shipments VALUES ('SHIP_A', 1, 'A', 'shipment', 'devnet'), ('SHIP_B', 2, 'B', 'shipment', 'devnet')`);
  // The other organization's device already reports on its own shipment.
  db.exec(`INSERT INTO readings (shipment_id, device_serial, temp_c, ingest_v, sensor_ok) VALUES ('SHIP_B', '${OTHER_ORG_DEV}', -18, 2, 1)`);
  return { db, env: { INGEST_KEY: KEY, WAITLIST_DB: d1(db) } };
}

const now = () => Math.floor(Date.now() / 1000);
async function ingest(env, body) {
  const warn = console.warn, logged = [];
  console.warn = (...a) => logged.push(a.join(" "));
  try {
    const res = await onRequestPost({ env, request: new Request("https://x/api/ingest", {
      method: "POST", headers: { "X-Ingest-Key": KEY, "content-type": "application/json" },
      body: JSON.stringify({ shipment_id: "SHIP_A", device_serial: GW, temp_c_centi: -1881, ...body }),
    }) });
    return { status: res.status, json: await res.json(), logged };
  } finally { console.warn = warn; }
}
const statusOf = (db, serial, ship = "SHIP_A") =>
  db.prepare("SELECT battery_pct, battery_mv, charging, battery_at FROM device_status WHERE shipment_id = ? AND device_serial = ?").get(ship, serial);
const count = (db, t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

test("ingest with device_status stores the device's latest battery", async () => {
  const { db, env } = setup();
  const t = now();
  const r = await ingest(env, { device_status: [{ device_serial: GW, battery_pct: 64, battery_mv: 3870, charging: false, status_at: t }] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.device_status, { accepted: 1, dropped: 0 });
  assert.deepEqual({ ...statusOf(db, GW) }, { battery_pct: 64, battery_mv: 3870, charging: 0, battery_at: t });
  // Next round overwrites in place: latest only, no history.
  await ingest(env, { device_status: [{ device_serial: GW, battery_pct: 63, charging: true, status_at: t + 300 }] });
  assert.deepEqual({ ...statusOf(db, GW) }, { battery_pct: 63, battery_mv: null, charging: 1, battery_at: t + 300 });
  assert.equal(count(db, "device_status"), 1);
});

test("ingest without device_status: reading stored as before, battery untouched", async () => {
  const { db, env } = setup();
  const r = await ingest(env, {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM readings WHERE shipment_id = 'SHIP_A'").get().n, 1);
  assert.equal(count(db, "device_status"), 0);
});

test("an older status_at never overwrites a newer stored value", async () => {
  const { db, env } = setup();
  const t = now();
  await ingest(env, { device_status: [{ device_serial: GW, battery_pct: 50, status_at: t }] });
  await ingest(env, { device_status: [{ device_serial: GW, battery_pct: 90, status_at: t - 600 }] });
  assert.equal(statusOf(db, GW).battery_pct, 50);
  assert.equal(statusOf(db, GW).battery_at, t);
});

test("invalid entries are dropped and logged; the reading and valid entries are kept", async () => {
  const { db, env } = setup();
  const t = now();
  // The Feather has reported on this shipment before.
  db.exec(`INSERT INTO readings (shipment_id, device_serial, temp_c, ingest_v, sensor_ok) VALUES ('SHIP_A', '${FEATHER}', -18, 2, 1)`);
  const r = await ingest(env, { device_status: [
    { device_serial: GW, battery_pct: 150, status_at: t },                 // pct out of range
    { device_serial: "deadbeef00", battery_pct: 50, status_at: t },        // unknown serial
    { device_serial: FEATHER, battery_pct: 40, status_at: t + 3600 },      // future
    { device_serial: FEATHER, battery_pct: 41, status_at: t },             // valid
  ] });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.device_status, { accepted: 1, dropped: 3 });
  assert.equal(r.logged.length, 3);
  assert.match(r.logged.join("\n"), /battery_pct must be an integer 0-100/);
  assert.match(r.logged.join("\n"), /deadbeef00: device has no readings on this shipment/);
  assert.match(r.logged.join("\n"), /status_at is in the future/);
  assert.equal(statusOf(db, GW), undefined);
  assert.equal(statusOf(db, FEATHER).battery_pct, 41);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM readings WHERE shipment_id = 'SHIP_A' AND device_serial = ?").get(GW).n, 1);
});

test("a device in another organization's deployment can't be updated through this field", async () => {
  const { db, env } = setup();
  const r = await ingest(env, { device_status: [{ device_serial: OTHER_ORG_DEV, battery_pct: 5, status_at: now() }] });
  assert.deepEqual(r.json.device_status, { accepted: 0, dropped: 1 });
  assert.equal(count(db, "device_status"), 0);
  assert.equal(statusOf(db, OTHER_ORG_DEV, "SHIP_B"), undefined);
});

test("validation: types, ranges, unknown fields left out", () => {
  const t = 1798000000;
  assert.ok(validateDeviceStatus({ device_serial: GW, battery_mv: 3870, status_at: t }, t).value);
  assert.ok(validateDeviceStatus({ device_serial: GW, charging: true, status_at: t }, t).value);
  for (const bad of [
    { device_serial: GW, status_at: t },                                  // no battery fields
    { device_serial: GW, battery_pct: 64.5, status_at: t },
    { device_serial: GW, battery_pct: -1, status_at: t },
    { device_serial: GW, battery_mv: 7000, status_at: t },
    { device_serial: GW, charging: 2, status_at: t },
    { device_serial: GW, battery_pct: 64, status_at: "1798000000" },
    { device_serial: "xyz", battery_pct: 64, status_at: t },
    { device_serial: GW, battery_pct: 64, status_at: t + 301 },
  ]) assert.ok(validateDeviceStatus(bad, t).error, JSON.stringify(bad));
  assert.ok(validateDeviceStatus({ device_serial: GW, battery_pct: 64, status_at: t + 300 }, t).value, "5 minutes ahead is allowed");
});

test("/api/readings returns device_status for this organization's shipment only", async () => {
  const { db, env } = setup();
  db.exec(`INSERT INTO device_status (shipment_id, device_serial, battery_pct, battery_at) VALUES ('SHIP_A', '${GW}', 64, 1798000000), ('SHIP_B', '${OTHER_ORG_DEV}', 5, 1798000000)`);
  const get = async (org, ship) => (await readingsGet({ env, data: { auth: { orgId: org } },
    request: new Request("https://x/api/readings?shipment_id=" + ship) })).json();
  const mine = await get(1, "SHIP_A");
  assert.equal(mine.ok, true, mine.error);
  assert.deepEqual(mine.device_status.map((x) => [x.device_serial, x.battery_pct]), [[GW, 64]]);
  const theirs = await get(1, "SHIP_B");
  assert.equal(theirs.ok, false, "another organization's shipment is not found");
});

test("card colour and battery line", () => {
  const nowMs = 1798000000 * 1000, iv = 300;
  const fresh = (pct, extra = {}) => batteryView({ status: { battery_pct: pct, charging: 0, battery_at: nowMs / 1000 - 60, ...extra },
    lastReadingMs: nowMs - 60e3, intervalSec: iv, nowMs });
  assert.deepEqual(fresh(64), { state: "ok", text: "Battery 64%" });
  assert.equal(fresh(25).state, "low");
  assert.equal(fresh(15).state, "crit");
  assert.equal(fresh(30).state, "ok");
  assert.equal(fresh(20).state, "low");
  assert.deepEqual(fresh(64, { charging: 1 }), { state: "ok", text: "Battery 64% · charging" });
  // No battery value ever reported → gray, "Battery —".
  assert.deepEqual(batteryView({ status: null, lastReadingMs: nowMs - 60e3, intervalSec: iv, nowMs }), { state: "gray", text: "Battery —" });
  assert.deepEqual(batteryView({ status: { battery_pct: null, battery_mv: 3800, battery_at: nowMs / 1000 }, lastReadingMs: nowMs - 60e3, intervalSec: iv, nowMs }).state, "gray");
  // Last reading older than 2 × interval → gray, with the last value and its age.
  const silent = batteryView({ status: { battery_pct: 64, charging: 0, battery_at: nowMs / 1000 - 3 * 3600 },
    lastReadingMs: nowMs - 3 * 3600e3, intervalSec: iv, nowMs });
  assert.deepEqual(silent, { state: "gray", text: "Battery 64% · 3 h ago" });
  // Reporting, but the battery value itself is old: colour stays, age shown.
  const oldBatt = batteryView({ status: { battery_pct: 10, charging: 0, battery_at: nowMs / 1000 - 3 * 3600 },
    lastReadingMs: nowMs - 60e3, intervalSec: iv, nowMs });
  assert.deepEqual(oldBatt, { state: "crit", text: "Battery 10% · 3 h ago" });
});

test("no device_status (gateway without the chain clock): its top-level battery is stored at once, timed at receipt", async () => {
  const { db, env } = setup();
  const before = now();
  const r = await ingest(env, { battery_pct: 72, battery_mv: 3950, charging: true, battery_low: false, charge_inhibited: false });
  assert.deepEqual(r.json.device_status, { accepted: 1, dropped: 0 });
  const st = statusOf(db, GW);
  assert.equal(st.battery_pct, 72);
  assert.equal(st.battery_mv, 3950);
  assert.equal(st.charging, 1);
  assert.ok(st.battery_at >= before && st.battery_at <= now());
});

test("a device_status entry for the uploading device wins over its top-level fields; unknowns are left out", async () => {
  const { db, env } = setup();
  const t = now() - 30;
  await ingest(env, { battery_pct: 10, device_status: [{ device_serial: GW, battery_pct: 64, status_at: t }] });
  assert.equal(statusOf(db, GW).battery_pct, 64);
  assert.equal(statusOf(db, GW).battery_at, t);
  const { db: db2, env: env2 } = setup();
  await ingest(env2, { battery_pct: 255, battery_mv: 0 });              // nothing known: nothing stored
  assert.equal(statusOf(db2, GW), undefined);
  await ingest(env2, { battery_pct: 255, battery_mv: 3800 });           // voltage only
  assert.deepEqual({ ...statusOf(db2, GW), battery_at: 0 }, { battery_pct: null, battery_mv: 3800, charging: null, battery_at: 0 });
});

// ── latest GPS per gateway (same route, allowed roles only) ──────────────────
test("/api/readings: latest GPS per gateway for admin/operator/staff, never the viewer or another organization", async () => {
  const { db, env } = setup();
  const ins = (ship, serial, gps, at) => db.prepare(
    "INSERT INTO readings (shipment_id, device_serial, temp_c, ingest_v, sensor_ok, gps_json, timestamp) VALUES (?, ?, -18, 2, 1, ?, ?)"
  ).run(ship, serial, gps === undefined ? null : JSON.stringify(gps), at);
  ins("SHIP_A", GW, { fix: true, lat: 41.88191, lon: -87.62784, sats: 7, age_s: 0 }, "2026-12-24T06:00:00Z");
  ins("SHIP_A", GW, { fix: true, lat: 41.88201, lon: -87.62790, sats: 8, age_s: 60 }, "2026-12-24T06:15:00Z");
  ins("SHIP_A", GW, { fix: false, reason: "no_fix" }, "2026-12-24T06:30:00Z");
  ins("SHIP_A", FEATHER, undefined, "2026-12-24T06:30:00Z");                   // Feathers have no GPS
  ins("SHIP_B", OTHER_ORG_DEV, { fix: true, lat: 1, lon: 2 }, "2026-12-24T06:30:00Z");
  const get = async (roles, org = 1, ship = "SHIP_A") => (await readingsGet({ env,
    data: { auth: { orgId: org, roles, can: { location: roles.some((r) => ["admin", "operator", "staff"].includes(r)) } } },
    request: new Request("https://x/api/readings?shipment_id=" + ship) })).json();

  const op = await get(["operator"]);
  assert.equal(op.ok, true, op.error);
  assert.equal(op.device_gps.length, 1, "only the gateway has an entry");
  const g = op.device_gps[0];
  assert.equal(g.device_serial, GW);
  assert.deepEqual(g.last, { fix: false, reason: "no_fix", at: "2026-12-24T06:30:00Z" });
  assert.deepEqual(g.last_fix, { lat: 41.88201, lon: -87.6279, sats: 8, at: "2026-12-24T06:14:00.000Z" }, "fix time = reading time − age_s");
  assert.ok(op.readings.every((r) => !("gps_json" in r)), "reading rows never carry GPS");

  for (const roles of [["admin"], ["staff"]]) assert.equal((await get(roles)).device_gps.length, 1, roles[0]);
  const viewer = await get(["viewer"]);
  assert.equal(viewer.ok, true);
  assert.equal("device_gps" in viewer, false, "the viewer role gets no location");
  assert.equal((await get(["operator"], 1, "SHIP_B")).ok, false, "another organization's shipment is not found");
});
