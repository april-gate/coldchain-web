// "Not charging" label and tooltip: ingest → device_status → dashboard (Web_Not_Charging_Tooltip_2027-01-02.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { onRequestPost, validateDeviceStatus } from "../functions/api/ingest.js";
import { onRequestGet as readingsGet } from "../functions/api/readings.js";
import { batteryView, notCharging, chargeHoldMessage, chargeTip } from "../public/shared/battery-status.js";

const KEY = "test-ingest-key";
const GW = "288485385e74", FEATHER = "aabbccddeeff";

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

function setup({ migrated = true } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shipments (shipment_id TEXT PRIMARY KEY, org_id INTEGER, name TEXT, type TEXT, blockchain_url TEXT);
           CREATE TABLE readings (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_id TEXT, device_id TEXT,
             device_serial TEXT, proof_count INTEGER, timestamp TEXT, temp_c REAL, ingest_v INTEGER,
             sensor_ok INTEGER, gps_json TEXT, received_at TEXT, source_ip TEXT);`);
  db.exec(readFileSync("schema/device_status.sql", "utf8"));
  if (migrated) db.exec(readFileSync("schema/device_status_charge.sql", "utf8"));
  db.exec(`INSERT INTO shipments VALUES ('SHIP_A', 1, 'A', 'shipment', 'devnet')`);
  return { db, env: { INGEST_KEY: KEY, WAITLIST_DB: d1(db) } };
}

async function ingest(env, body) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const res = await onRequestPost({ env, request: new Request("https://x/api/ingest", {
      method: "POST", headers: { "X-Ingest-Key": KEY, "content-type": "application/json" },
      body: JSON.stringify({ shipment_id: "SHIP_A", device_serial: GW, temp_c_centi: 1250, ...body }),
    }) });
    return { status: res.status, json: await res.json() };
  } finally { console.warn = warn; }
}
const row = (db, serial = GW) => ({ ...db.prepare("SELECT * FROM device_status WHERE device_serial = ?").get(serial) });

const FIRMWARE = {
  battery_pct: 62, battery_mv: 3912, charging: false, charge_inhibited: true,
  usb_power: true, charge_hold: "probe_warming", charge_starts_at: "2027-01-02T18:35:00Z",
  charge_rule: "probe", battery_temp_c: 4.1, battery_ntc_mv: 2931,
};

test("ingest stores the not-charging fields with the battery, not the diagnostic millivolts", async () => {
  const { db, env } = setup();
  const r = await ingest(env, FIRMWARE);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const s = row(db);
  assert.deepEqual([s.usb_power, s.charging, s.charge_hold, s.charge_starts_at, s.charge_rule, s.battery_temp_c],
    [1, 0, "probe_warming", "2027-01-02T18:35:00Z", "probe", 4.1]);
  assert.equal("battery_ntc_mv" in s, false);
});

test("the gateway's own fields fill its device_status entry when the entry leaves them out", async () => {
  const { db, env } = setup();
  const t = Math.floor(Date.now() / 1000);
  await ingest(env, { ...FIRMWARE, device_status: [{ device_serial: GW, battery_pct: 62, charging: false, status_at: t }] });
  assert.equal(row(db).charge_hold, "probe_warming");
  assert.equal(row(db).usb_power, 1);
});

test("device_status entries carry the fields for other devices too", () => {
  const t = Math.floor(Date.now() / 1000);
  const v = validateDeviceStatus({ device_serial: FEATHER, charging: false, usb_power: true, charge_hold: "cell_hot",
    battery_temp_c: 47.26, status_at: t }, t).value;
  assert.deepEqual([v.usb_power, v.charge_hold, v.battery_temp_c], [1, "cell_hot", 47.3]);
  assert.ok(validateDeviceStatus({ device_serial: FEATHER, usb_power: false, status_at: t }, t).value, "usb_power alone is a battery field");
});

test("a malformed field is dropped on its own; the battery is kept", () => {
  const t = Math.floor(Date.now() / 1000);
  const v = validateDeviceStatus({ device_serial: GW, battery_pct: 50, usb_power: "yes", charge_hold: "<b>x</b>",
    charge_starts_at: "soon", charge_rule: 3, battery_temp_c: "cold", status_at: t }, t).value;
  assert.equal(v.battery_pct, 50);
  assert.deepEqual([v.usb_power, v.charge_hold, v.charge_starts_at, v.charge_rule, v.battery_temp_c], [null, null, null, null, null]);
});

test("before the migration, ingest and the dashboard read still work with the battery fields only", async () => {
  const { db, env } = setup({ migrated: false });
  const r = await ingest(env, FIRMWARE);
  assert.equal(r.status, 200);
  assert.equal(row(db).battery_pct, 62);
  const j = await (await readingsGet({ env, data: { auth: { orgId: 1 } },
    request: new Request("https://x/api/readings?shipment_id=SHIP_A") })).json();
  assert.equal(j.device_status[0].battery_pct, 62);
  assert.equal(j.device_status[0].usb_power, undefined);
});

test("the dashboard read returns the not-charging fields", async () => {
  const { env } = setup();
  await ingest(env, FIRMWARE);
  const j = await (await readingsGet({ env, data: { auth: { orgId: 1 } },
    request: new Request("https://x/api/readings?shipment_id=SHIP_A") })).json();
  const d = j.device_status[0];
  assert.deepEqual([d.usb_power, d.charge_hold, d.charge_rule, d.battery_temp_c], [1, "probe_warming", "probe", 4.1]);
});

// ── label ──
const nowMs = Date.parse("2027-01-02T18:00:00Z");
const base = { battery_pct: 62, battery_mv: 3912, charging: 0, usb_power: 1, battery_at: nowMs / 1000 - 60 };
const label = (st) => batteryView({ status: st, lastReadingMs: nowMs - 60e3, intervalSec: 300, nowMs }).text;

test("plugged in and not charging shows the label; unplugged or older firmware does not", () => {
  assert.equal(label(base), "Battery 62% · not charging");
  assert.equal(label({ ...base, usb_power: 0 }), "Battery 62%");
  assert.equal(label({ ...base, usb_power: null }), "Battery 62%", "older firmware: no usb_power");
  const { usb_power, ...old } = base;
  assert.equal(label(old), "Battery 62%");
  assert.equal(label({ ...base, charging: 1 }), "Battery 62% · charging");
  assert.equal(notCharging({ ...base, usb_power: 0 }), false);
  assert.equal(chargeTip({ ...base, usb_power: 0 }), null);
});

// ── tooltip ──
const msg = (extra, opts = {}) => chargeHoldMessage({ ...base, ...extra }, { nowMs, fmtClock: () => "14:35", ...opts });

test("each charge_hold code renders its message", () => {
  assert.equal(msg({ charge_hold: "cell_cold", battery_temp_c: 4.1 }),
    "Waiting for the battery to warm up. Battery at 4.1 °C; charging starts at 10 °C.");
  assert.equal(msg({ charge_hold: "cell_too_cold" }),
    "Battery too cold to charge (below -12 °C). Charging starts once it warms to 10 °C.");
  assert.equal(msg({ charge_hold: "cell_hot", battery_temp_c: 46.24 }),
    "Battery too warm to charge (46.2 °C). Charging resumes below 45 °C.");
  assert.equal(msg({ charge_hold: "probe_warming", charge_starts_at: "2027-01-02T18:35:00Z" }),
    "Warming up after the cold. Charging starts around 14:35 if the device stays above 10 °C and below 45 °C.");
  assert.equal(msg({ charge_hold: "probe_cold" }, { tempC: 3.44 }),
    "Too cold to charge. The sensor reads 3.4 °C. Charging starts after the device has been above 10 °C for about 45 minutes.");
  assert.equal(msg({ charge_hold: "probe_no_reading" }),
    "Charging paused: no temperature reading, so the device can't confirm the battery is warm enough.");
  assert.equal(msg({ charge_hold: "full" }), "Battery full.");
  assert.equal(msg({ charge_hold: "other" }),
    "Plugged in, not charging. The charger may be finishing, or the power source may be too weak.");
});

test("probe_warming with a past charge_starts_at says any minute", () => {
  assert.equal(msg({ charge_hold: "probe_warming", charge_starts_at: "2027-01-02T17:55:00Z" }),
    "Charging should start any minute if the device stays above 10 °C and below 45 °C.");
});

test("an unknown or missing code shows the generic message", () => {
  assert.equal(msg({ charge_hold: "brownout" }), "Plugged in, not charging.");
  assert.equal(msg({ charge_hold: null }), "Plugged in, not charging.");
});

test("the second line lists only the measurements that came in; the note gives the time", () => {
  const full = chargeTip({ ...base, charge_hold: "full", charge_rule: "probe", battery_temp_c: 4.1 },
    { tempC: 12.5, nowMs, fmtWhen: () => "Jan 2, 17:59" });
  assert.equal(full.text, "Battery full.\nBattery 62 % · 3.91 V · Battery temp 4.1 °C · Sensor 12.5 °C · Decided by: temperature probe");
  assert.equal(full.note, "as of Jan 2, 17:59");
  const bare = chargeTip({ charging: 0, usb_power: 1, charge_rule: "cell_too_cold", battery_at: 0 }, { nowMs });
  assert.equal(bare.text, "Plugged in, not charging.\nDecided by: battery sensor");
  assert.equal(bare.note, "");
});

test("the tooltip follows the shipment's display unit", () => {
  const F = (c, d) => (c * 9 / 5 + 32).toFixed(d) + " °F";
  assert.equal(msg({ charge_hold: "cell_hot", battery_temp_c: 46 }, { fmtTemp: F }),
    "Battery too warm to charge (114.8 °F). Charging resumes below 113 °F.");
});

test("dashboard: not-charging (i) computed when shown; never an alert", () => {
  const html = readFileSync("public/operator/dashboard.html", "utf8");
  assert.match(html, /data-charge="/);
  assert.match(html, /window\.agChargeTip\(serial\)/);
  assert.match(html, /BAT\.notCharging\(st\)/);
  assert.doesNotMatch(html, /charge_hold|usb_power/, "no logic on the raw fields in the page: the shared module decides");
});
