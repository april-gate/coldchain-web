import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost, cellOf, bootJson } from "../functions/api/ingest.js";

const GW = "288485385e74";
const SHIP = "2Y42sfm1AyH2yxE4m5NrZXbgHyikZZw2L8DCX5gk8qvP";

function setup({ migrated = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shipments (shipment_id TEXT PRIMARY KEY, org_id INTEGER);
           CREATE TABLE device_identity (serial TEXT PRIMARY KEY, identity_pub TEXT);
           CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, device_id TEXT, device_serial TEXT,
             proof_count INTEGER, timestamp TEXT, temp_c REAL, ingest_v INTEGER, sensor_ok INTEGER, gps_json TEXT,
             received_at TEXT, source_ip TEXT, device_identity_pub TEXT);`);
  db.exec(readFileSync("schema/device_status.sql", "utf8"));
  if (migrated) {
    db.exec(readFileSync("schema/readings_boot.sql", "utf8"));
    db.exec(readFileSync("schema/shipment_locations.sql", "utf8"));
    db.exec(readFileSync("schema/ingest_log.sql", "utf8"));
  }
  db.prepare("INSERT INTO shipments VALUES (?, 1)").run(SHIP);
  const env = { INGEST_KEY: "k", WAITLIST_DB: { prepare: (sql) => { let a = []; const st = {
    bind: (...x) => { a = x; return st; }, first: async () => db.prepare(sql).get(...a) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...a) }), run: async () => db.prepare(sql).run(...a) }; return st; } } };
  const post = async (body) => (await onRequestPost({ env, request: new Request("https://x/api/ingest", {
    method: "POST", headers: { "X-Ingest-Key": "k" }, body: JSON.stringify(body) }) }));
  return { db, post };
}

const CELL = { rat: "LTE CAT-M1", mcc: 310, mnc: 410, tac: 18971, cell_id: 12345678, rsrp: -95 };
const example = (over = {}) => ({
  v: 1, device_id: "lilygo-gw-01", device_serial: GW, shipment_id: SHIP, proof_count: 59, sensor_ok: true,
  timestamp: "2026-12-25T22:47:32Z", temp_c_centi: -512,
  battery_pct: 86, battery_low: false, battery_mv: 3990, charging: false, charge_inhibited: true,
  device_status: [{ device_serial: GW, battery_pct: 86, battery_mv: 3990, charging: false, status_at: 1798238852 }],
  boot: { reset_reason: "usb", uptime_s: 49210 },
  cell: CELL, ...over,
});
const last = (db) => ({ ...db.prepare("SELECT * FROM readings ORDER BY id DESC LIMIT 1").get() });
const trail = (db) => db.prepare("SELECT device_serial, source, mcc, mnc, tac, cell_id, rat, rsrp, samples FROM shipment_locations ORDER BY id").all().map((x) => ({ ...x }));

test("the example: 200, cell on the shipment's trail, battery as the latest status, boot verbatim, all of it in the log", async () => {
  const { db, post } = setup();
  assert.equal((await post(example())).status, 200);
  const r = last(db);
  assert.equal("cell_json" in r, false);
  assert.equal("battery_pct" in r, false, "battery is not on readings");
  assert.deepEqual(trail(db), [{ device_serial: GW, source: "cell", mcc: 310, mnc: 410, tac: 18971, cell_id: 12345678,
    rat: "LTE CAT-M1", rsrp: -95, samples: 1 }]);
  assert.deepEqual(JSON.parse(r.boot_json), { reset_reason: "usb", uptime_s: 49210 });
  assert.deepEqual({ ...db.prepare("SELECT device_serial, battery_pct, battery_mv, charging, battery_at FROM device_status").get() },
    { device_serial: GW, battery_pct: 86, battery_mv: 3990, charging: 0, battery_at: 1798238852 });
  assert.equal(JSON.parse(db.prepare("SELECT body FROM ingest_log").get().body).battery_mv, 3990, "history: in the log");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'device_status_history'").get().n, 0);
});

test("over WiFi (no cell): 200, nothing on the trail", async () => {
  const { db, post } = setup();
  const { cell, ...wifi } = example();
  assert.equal((await post(wifi)).status, 200);
  assert.deepEqual(trail(db), []);
});

test("the trail: same cell extends the row, a new cell starts one", async () => {
  const { db, post } = setup();
  await post(example());
  await post(example({ cell: { ...CELL, rsrp: -101 } }));
  await post(example({ cell: { ...CELL, cell_id: 12345679 } }));
  await post(example({ cell: undefined }));                          // WiFi: no change
  await post(example());                                             // back on the first cell: a new stretch
  assert.deepEqual(trail(db).map((t) => [t.cell_id, t.samples, t.rsrp]),
    [[12345678, 2, -101], [12345679, 1, -95], [12345678, 1, -95]]);
});

test("a malformed cell is dropped, the reading kept", async () => {
  const { db, post } = setup();
  for (const bad of [{ ...CELL, cell_id: 0 }, { ...CELL, tac: 70000 }, { ...CELL, mcc: 0 }, { ...CELL, rsrp: 5 }, "310-410", [1]]) {
    assert.equal((await post(example({ cell: bad }))).status, 200, JSON.stringify(bad));
    assert.equal(last(db).temp_c, -5.12);
  }
  assert.deepEqual(trail(db), [], "no malformed cell on the trail");
  assert.equal(cellOf({ ...CELL, rsrp: undefined }) !== null, true, "rsrp is optional");
  assert.equal(bootJson({ reset_reason: "", uptime_s: 1 }), null);
  assert.equal(bootJson({ reset_reason: "panic", uptime_s: -1 }), null);
});

test("the same device_status entry twice: one latest status, two uploads in the log", async () => {
  const { db, post } = setup();
  await post(example());
  await post(example({ timestamp: "2026-12-25T23:02:32Z" }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM device_status").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ingest_log").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM readings").get().n, 2);
});

test("unknown battery (255 / 0) is left out of the latest status", async () => {
  const { db, post } = setup();
  await post(example({ battery_pct: 255, battery_mv: 0, charging: undefined, device_status: undefined }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM device_status").get().n, 0);
});

test("before the migration: readings still stored (no boot column, no location or log tables)", async () => {
  const { db, post } = setup({ migrated: false });
  assert.equal((await post(example())).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM readings").get().n, 1);
  assert.equal(db.prepare("SELECT battery_pct FROM device_status").get().battery_pct, 86, "latest status still written");
});

test("ingest_log keeps every authenticated upload exactly as received, accepted or rejected", async () => {
  const { db, post } = setup();
  const body = example();
  await post(body);
  await post({ ...body, temp_c_centi: "hot", shipment_id: SHIP });            // 400: rejected, still logged
  const rows = db.prepare("SELECT shipment_id, device_serial, status, body, truncated FROM ingest_log ORDER BY id").all().map((x) => ({ ...x }));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.shipment_id, r.device_serial, r.status, r.truncated]), [[SHIP, GW, 200, 0], [SHIP, GW, 400, 0]]);
  assert.deepEqual(JSON.parse(rows[0].body), body, "verbatim, cell and all");
});

test("ingest_log: unauthenticated requests are not logged; unreadable bodies are", async () => {
  const { db, post } = setup();
  const env = { INGEST_KEY: "k", WAITLIST_DB: { prepare: () => { throw new Error("must not touch the DB"); } } };
  assert.equal((await onRequestPost({ env, request: new Request("https://x", { method: "POST", body: "{}" }) })).status, 401);
  // garbage with the right key: 400, logged as sent
  assert.equal((await post("not json")).status, 400);
  const row = db.prepare("SELECT shipment_id, status, body FROM ingest_log").get();
  assert.deepEqual({ ...row }, { shipment_id: null, status: 400, body: JSON.stringify("not json") });
});

test("ingest_log is internal: no code outside ingest and schema mentions it", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const files = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  for (const d of ["functions", "server", "public", "src"]) walk(d);
  const hits = files.filter((f) => /\.(js|mjs|ts|html)$/.test(f) && f !== join("functions", "api", "ingest.js") &&
    readFileSync(f, "utf8").includes("ingest_log"));
  assert.deepEqual(hits, []);
});
