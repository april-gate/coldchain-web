import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveCell, radioOf } from "../server/cell-location.js";
import { onRequestGet as readingsGet } from "../functions/api/readings.js";

const CELL = { rat: "LTE CAT-M1", mcc: 310, mnc: 410, tac: 18971, cell_id: 12345678, rsrp: -95 };
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shipments (shipment_id TEXT PRIMARY KEY, org_id INTEGER, type TEXT, blockchain_url TEXT);
           CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, device_id TEXT, device_serial TEXT,
             proof_count INTEGER, timestamp TEXT, temp_c REAL, ingest_v INTEGER, sensor_ok INTEGER, gps_json TEXT,
             received_at TEXT, source_ip TEXT, device_identity_pub TEXT);`);
  db.exec(readFileSync("schema/device_status.sql", "utf8"));
  db.exec(readFileSync("schema/readings_boot_battery.sql", "utf8"));
  db.exec(readFileSync("schema/shipment_locations.sql", "utf8"));
  db.exec("INSERT INTO shipments VALUES ('S', 1, 'x', 'devnet'), ('OTHER', 2, 'x', 'devnet')");
  const wrap = { prepare: (sql) => { let a = []; const st = {
    bind: (...x) => { a = x; return st; }, first: async () => db.prepare(sql).get(...a) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...a) }), run: async () => db.prepare(sql).run(...a) }; return st; } };
  return { db, env: { WAITLIST_DB: wrap, OPENCELLID_KEY: "test-key" } };
}
const fakeFetch = (body, calls) => async (url) => { calls.push(String(url)); return new Response(JSON.stringify(body), { status: 200 }); };

test("a found cell is looked up once and cached", async () => {
  const { db, env } = setup(), calls = [];
  const f = fakeFetch({ lat: 41.8819, lon: -87.6278, range: 1695, mcc: 310 }, calls);
  const a = await resolveCell(env, CELL, f);
  assert.deepEqual([a.lat, a.lon, a.accuracy_m], [41.8819, -87.6278, 1695]);
  assert.match(calls[0], /lac=18971/); assert.match(calls[0], /cellid=12345678/); assert.match(calls[0], /radio=LTE/);
  await resolveCell(env, CELL, f);
  assert.equal(calls.length, 1, "cached: no second lookup");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cell_locations").get().n, 1);
});

test("not found is cached as a miss; key or quota errors are not cached", async () => {
  const { db, env } = setup(), calls = [];
  await resolveCell(env, CELL, fakeFetch({ error: "Cell not found", code: 1 }, calls));
  assert.deepEqual({ ...db.prepare("SELECT lat, lon FROM cell_locations").get() }, { lat: null, lon: null });
  await resolveCell(env, CELL, fakeFetch({}, calls));
  assert.equal(calls.length, 1, "a fresh miss is not retried");

  const s2 = setup();
  assert.equal(await resolveCell(s2.env, CELL, fakeFetch({ error: "Invalid API key", code: 2 }, [])), null);
  assert.equal(s2.db.prepare("SELECT COUNT(*) AS n FROM cell_locations").get().n, 0);
  assert.equal(await resolveCell({ ...s2.env, OPENCELLID_KEY: "" }, CELL, () => { throw new Error("must not call"); }), null);
  assert.equal(await resolveCell(s2.env, CELL, async () => { throw new Error("network"); }), null, "never throws");
  assert.equal(radioOf("LTE NB-IOT"), "NBIOT");
});

test("/api/readings: latest cell + position for admin/operator/staff, never the viewer or reading rows", async () => {
  const { db, env } = setup();
  const ins = (ship, serial, cell, at) => {
    db.prepare("INSERT INTO readings (shipment_id, device_serial, temp_c, ingest_v, sensor_ok, timestamp) VALUES (?, ?, -18, 2, 1, ?)").run(ship, serial, at);
    if (cell) db.prepare(`INSERT INTO shipment_locations (shipment_id, device_serial, source, mcc, mnc, tac, cell_id, rat, rsrp, first_seen_at, last_seen_at)
      VALUES (?, ?, 'cell', ?, ?, ?, ?, ?, ?, ?, ?)`).run(ship, serial, cell.mcc, cell.mnc, cell.tac, cell.cell_id, cell.rat, cell.rsrp,
      at.replace("T", " ").replace("Z", ""), at.replace("T", " ").replace("Z", ""));
  };
  ins("S", "288485385e74", { ...CELL, cell_id: 1 }, "2026-12-25T20:00:00Z");
  ins("S", "288485385e74", CELL, "2026-12-25T21:00:00Z");
  ins("S", "288485385e74", null, "2026-12-25T22:00:00Z");            // later WiFi reading: last cell still shown
  ins("S", "50787dc98a6c", null, "2026-12-25T22:00:00Z");            // never on cellular: no entry
  ins("OTHER", "aa", CELL, "2026-12-25T22:00:00Z");
  db.prepare("INSERT INTO cell_locations (mcc, mnc, tac, cell_id, lat, lon, accuracy_m, provider) VALUES (310, 410, 18971, 12345678, 41.88, -87.62, 1695, 'opencellid')").run();
  const get = async (roles, waitUntil) => (await readingsGet({ env, waitUntil,
    data: { auth: { orgId: 1, roles, can: { location: roles.some((r) => ["admin", "operator", "staff"].includes(r)) } } },
    request: new Request("https://x/api/readings?shipment_id=S") })).json();

  for (const roles of [["admin"], ["operator"], ["staff"]]) {
    const j = await get(roles);
    assert.equal(j.ok, true, j.error);
    assert.equal(j.device_cell.length, 1, roles[0]);
    const c = j.device_cell[0];
    assert.deepEqual([c.device_serial, c.lat, c.lon, c.accuracy_m, c.located, c.at], ["288485385e74", 41.88, -87.62, 1695, true, "2026-12-25T21:00:00Z"]);
    assert.ok(j.readings.every((r) => !("gps_json" in r)));
    assert.deepEqual(j.route.map((p) => [p.from, p.lat, p.accuracy_m]),
      [["2026-12-25T20:00:00Z", null, null], ["2026-12-25T21:00:00Z", 41.88, 1695]], "route: oldest first, unknown cells without a position");
  }
  const viewer = await get(["viewer"]);
  assert.equal(viewer.ok, true);
  assert.equal("device_cell" in viewer, false, "the viewer role (public login) gets no location");
  assert.equal("route" in viewer, false, "nor the route");
  const raw = JSON.stringify(viewer);
  for (const leak of ["41.88", "-87.62", "12345678", "18971", "lat", "lon", "cell_id", "rsrp"]) assert.ok(!raw.includes(leak), "viewer response leaks " + leak);

  db.exec("DELETE FROM cell_locations");
  env.OPENCELLID_KEY = "";   // tests stay offline: the queued lookup returns without calling out
  const queued = [];
  const j = await get(["admin"], (p) => queued.push(p));
  assert.equal(j.device_cell[0].located, null, "not looked up yet");
  assert.equal(queued.length, 2, "latest cell + the earlier route cell queued after the response");
  assert.ok(j.route.every((p) => !("unresolved" in p) && !("cell_id" in p)), "route sends no cell ids");
  await Promise.all(queued);
});
