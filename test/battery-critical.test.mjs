/**
 * Battery critical: at 5 % or less the gateway sends one last reading with
 * "battery_critical": true, then pauses until it is charged above 10 %.
 * Only a JSON true counts; anything else is "not critical" and never a 400.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost } from "../functions/api/ingest.js";
import { listReadings } from "../server/org-data.js";

const GW = "288485385e74";
const SHIP = "2Y42sfm1AyH2yxE4m5NrZXbgHyikZZw2L8DCX5gk8qvP";
const AUTH = { orgId: 1, role: "operator", roles: ["operator"] };

function setup({ migrated = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shipments (shipment_id TEXT PRIMARY KEY, org_id INTEGER);
           CREATE TABLE device_identity (serial TEXT PRIMARY KEY, identity_pub TEXT);
           CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, device_id TEXT, device_serial TEXT,
             proof_count INTEGER, timestamp TEXT, temp_c REAL, ingest_v INTEGER, sensor_ok INTEGER, gps_json TEXT,
             received_at TEXT, source_ip TEXT, device_identity_pub TEXT);`);
  db.exec(readFileSync("schema/device_status.sql", "utf8"));
  db.exec(readFileSync("schema/readings_boot.sql", "utf8"));
  if (migrated) db.exec(readFileSync("schema/readings_battery_critical.sql", "utf8"));
  db.prepare("INSERT INTO shipments VALUES (?, 1)").run(SHIP);
  const d1 = { prepare: (sql) => { let a = []; const st = {
    bind: (...x) => { a = x; return st; }, first: async () => db.prepare(sql).get(...a) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...a).map((r) => ({ ...r })) }), run: async () => db.prepare(sql).run(...a) }; return st; } };
  const post = async (body) => (await onRequestPost({ env: { INGEST_KEY: "k", WAITLIST_DB: d1 }, request: new Request("https://x/api/ingest", {
    method: "POST", headers: { "X-Ingest-Key": "k" }, body: JSON.stringify(body) }) }));
  return { db, d1, post };
}
const reading = (over = {}) => ({ v: 1, device_serial: GW, shipment_id: SHIP, temp_c: -18.2, unit: "C",
  battery_pct: 5, battery_low: true, battery_mv: 3420, ...over });
const flags = (db) => db.prepare("SELECT battery_critical FROM readings ORDER BY id").all().map((r) => r.battery_critical);

test("battery_critical: true stores 1; the next reading without it stores NULL", async () => {
  const { db, d1, post } = setup();
  assert.equal((await post(reading({ battery_critical: true }))).status, 200);
  assert.equal((await post(reading({ battery_pct: 11 }))).status, 200);
  assert.deepEqual(flags(db), [1, null]);
  // The dashboard gets the flag with the readings (newest first).
  const rs = await listReadings(d1, AUTH, SHIP, { order: "desc" });
  assert.deepEqual(rs.map((r) => r.battery_critical), [null, 1]);
});

test('only JSON true counts: "yes", 1, false and "true" are not critical, and never a 400', async () => {
  const { db, post } = setup();
  for (const v of ["yes", 1, false, "true", null, {}]) {
    assert.equal((await post(reading({ battery_critical: v }))).status, 200, JSON.stringify(v));
  }
  assert.deepEqual(flags(db), [null, null, null, null, null, null]);
});

test("before the migration the reading is still stored", async () => {
  const { db, d1, post } = setup({ migrated: false });
  assert.equal((await post(reading({ battery_critical: true }))).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM readings").get().n, 1);
  const rs = await listReadings(d1, AUTH, SHIP, { order: "desc" });
  assert.equal(rs.length, 1);
  assert.equal(rs[0].battery_critical, undefined);
});

test("the dashboard pauses only monitors, on a latest reading flagged exactly 1; Verify never sees it", () => {
  const dash = readFileSync("public/operator/dashboard.html", "utf8");
  const paused = dash.slice(dash.indexOf("function pausedSince"), dash.indexOf("var PAUSE_TIP"));
  assert.match(paused, /if \(!isMonitor\(\)\) return null;/, "shipments are never paused");
  assert.match(paused, /rs\[0\]\.battery_critical === 1/);
  assert.match(dash, /meta\.type === "long_term_monitoring"/);
  assert.ok(!/shipCritical|SHIP_CRIT_TIP|battery_pct <= 5/.test(dash), "no battery alert for shipments");
  assert.match(dash, /Battery critically low/);
  assert.match(dash, /paused, battery critical/);
  assert.ok(!/battery_critical/.test(readFileSync("public/verify.html", "utf8")));
});
