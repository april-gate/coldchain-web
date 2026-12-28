/**
 * Temperature display unit (°C / °F).
 *
 * °F only changes what operators see and how they type a range in. Everything
 * stored, anchored and verified is °C. These tests pin that down: the
 * conversion and its inward rounding, the shipment's temp_display_unit being
 * saved but never entering the config JSON, and old databases without the
 * column still working (every earlier shipment reads 'C').
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { Keypair } from "@solana/web3.js";
import { onRequestPost as create } from "../functions/api/shipments/create.js";
import { getShipment, listShipments } from "../server/org-data.js";

// The module is a classic browser script; run it in a sandbox to get AGTemp.
function loadAGTemp(store = {}) {
  const ctx = { localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } } };
  ctx.window = ctx;
  vm.runInNewContext(readFileSync(new URL("../public/shared/temp-units.js", import.meta.url), "utf8"), ctx);
  return ctx.AGTemp;
}
const T = loadAGTemp();
// Objects made inside the sandbox have its prototypes; copy before deepEqual.
const plain = (o) => ({ ...o });

test("°F range → anchored °C: 2 decimals, rounded inward, reads back as typed", () => {
  assert.deepEqual(plain(T.fRangeToC(36, 46)), { min: 2.23, max: 7.77 });
  // Inward: never wider than what was typed.
  for (const [a, b] of [[36, 46], [-13, 5], [35.6, 46.4], [33.1, 39.9], [-40, 0], [41, 41.5]]) {
    const c = T.fRangeToC(a, b);
    assert.ok(T.cToF(c.min) >= a - 1e-9, `min ${a}`);
    assert.ok(T.cToF(c.max) <= b + 1e-9, `max ${b}`);
    assert.equal(T.num(T.cToF(c.min), 1), T.num(a, 1));   // shown back as typed
    assert.equal(T.num(T.cToF(c.max), 1), T.num(b, 1));
    assert.equal(Math.round(c.min * 100), c.min * 100);   // 2 decimals
  }
  // Exact conversions don't drift from float noise.
  assert.deepEqual(plain(T.fRangeToC(35.6, 46.4)), { min: 2, max: 8 });
  assert.deepEqual(plain(T.fRangeToC(-13, 5)), { min: -25, max: -15 });
  // °C passes through untouched.
  assert.deepEqual(plain(T.toAnchoredC(2, 8, "C")), { min: 2, max: 8 });
});

test("display: every value carries its unit", () => {
  assert.equal(T.fmtRange(2, 8, "C"), "2 to 8 °C");
  assert.equal(T.fmtRange(2, 8, "F"), "35.6 to 46.4 °F");
  assert.equal(T.fmtRange(-25, -15, "F"), "-13 to 5 °F");
  assert.equal(T.fmt(4.5, "C"), "4.50 °C");
  assert.equal(T.fmt(4.5, "F"), "40.10 °F");
  assert.equal(T.fmt(null, "F"), "—");
  assert.equal(T.axis(0, "F"), "32.0");
});

test("the form starts on °C unless °F was picked before in this browser", () => {
  assert.equal(loadAGTemp().getUnit(), "C");
  const store = {};
  const t = loadAGTemp(store);
  t.setUnit("F");
  assert.equal(loadAGTemp(store).getUnit(), "F");
  assert.equal(loadAGTemp({ [T.KEY]: "kelvin" }).getUnit(), "C");
});

test("a range that looks like the other unit gets a warning", () => {
  assert.match(T.unitWarning(2, 8, "F"), /usual °C numbers.*Did you mean °C\?/);
  assert.match(T.unitWarning(36, 46, "C"), /usual °F numbers.*Did you mean °F\?/);
  assert.match(T.unitWarning(20, 40, "C"), /warm for cold goods/);
  assert.equal(T.unitWarning(36, 46, "F"), "");
  assert.equal(T.unitWarning(2, 8, "C"), "");
  assert.equal(T.unitWarning(-25, -15, "C"), "");
});

// ── the shipment record ─────────────────────────────────────────────────────
const AUTH = { orgId: 1, userId: "user_1", email: "a@b.c", role: "operator", roles: ["operator"], can: { writeDeployments: true } };
const SHIPMENT = {
  type: "shipment", name: "Test lot", tier: "Essential", temp_c_min: 2.23, temp_c_max: 7.77, num_devices: 2,
  reading_interval_min: 15, anchor_cadence: "hourly", estimated_duration: "2_4d", origin: "A", destination: "B",
};
const KP = Keypair.generate();

/** A D1 stand-in that keeps each INSERT's column list; `hasColumn` false = before the migration. */
function fakeDb({ hasColumn = true, rows = [] } = {}) {
  const inserts = [];
  const missing = (sql) => !hasColumn && /temp_display_unit/.test(sql);
  return {
    inserts,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async run() {
          if (/INSERT INTO shipments/.test(sql)) {
            if (missing(sql)) throw new Error("table shipments has no column named temp_display_unit");
            const cols = sql.match(/\(([^)]*)\)\s*VALUES/s)[1].split(",").map((c) => c.trim());
            inserts.push(Object.fromEntries(cols.filter((c) => c !== "created_at").map((c, i) => [c, args[i]])));
          }
          return {};
        },
        async first() {
          if (/SELECT default_network/.test(sql)) return { default_network: "mainnet" };
          if (missing(sql)) throw new Error("no such column: temp_display_unit");
          return rows[0] || null;
        },
        async all() {
          if (missing(sql)) throw new Error("no such column: temp_display_unit");
          return { results: rows };
        },
      };
      return stmt;
    },
  };
}

async function createWith(body, db) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (_u, init) => {
    const m = JSON.parse(init.body).method;
    const result = m === "getLatestBlockhash" ? { value: { blockhash: "11111111111111111111111111111111" } } : "5sig";
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  };
  try {
    const res = await create({
      request: new Request("https://x/api/shipments/create", { method: "POST", body: JSON.stringify(body) }),
      env: { MAINNET_URL: "https://m.example", APRILGATE_MAINNET_KEYPAIR: JSON.stringify([...KP.secretKey]), WAITLIST_DB: db },
      data: { auth: AUTH },
    });
    return res.json();
  } finally { globalThis.fetch = orig; }
}

test("°F is saved as the shipment's display unit; the config JSON stays °C with no unit field", async () => {
  const db = fakeDb();
  const j = await createWith({ ...SHIPMENT, temp_display_unit: "F" }, db);
  assert.equal(j.ok, true, j.error);
  const row = db.inserts[0];
  assert.equal(row.temp_display_unit, "F");
  assert.equal(row.temp_c_min, 2.23);
  assert.equal(row.temp_c_max, 7.77);
  const cfg = JSON.parse(row.config_json);
  assert.equal(cfg.temp_c_min, 2.23);
  assert.equal(cfg.temp_c_max, 7.77);
  assert.ok(!JSON.stringify(cfg).includes("display_unit") && !JSON.stringify(cfg).includes("°F"));
});

test("no unit, or anything but F, saves C", async () => {
  for (const u of [undefined, "C", "f", "kelvin", 1]) {
    const db = fakeDb();
    const j = await createWith({ ...SHIPMENT, temp_display_unit: u }, db);
    assert.equal(j.ok, true, j.error);
    assert.equal(db.inserts[0].temp_display_unit, "C", String(u));
  }
});

test("before the migration: create still saves the shipment, reads report C", async () => {
  const db = fakeDb({ hasColumn: false, rows: [{ shipment_id: "S1", temp_c_min: 2, temp_c_max: 8 }] });
  const j = await createWith({ ...SHIPMENT, temp_display_unit: "F" }, db);
  assert.equal(j.ok, true, j.error);
  assert.equal(j.warning, undefined);
  assert.ok(!("temp_display_unit" in db.inserts[0]));
  assert.equal((await getShipment(db, AUTH, "S1")).temp_display_unit, "C");
  assert.equal((await listShipments(db, AUTH))[0].temp_display_unit, "C");
});

test("after the migration: reads return the saved unit", async () => {
  const db = fakeDb({ rows: [{ shipment_id: "S1", temp_display_unit: "F" }] });
  assert.equal((await getShipment(db, AUTH, "S1")).temp_display_unit, "F");
  assert.equal((await listShipments(db, AUTH))[0].temp_display_unit, "F");
});

test("Verify never uses the display unit", () => {
  const verify = readFileSync(new URL("../public/verify.html", import.meta.url), "utf8");
  assert.ok(!/temp-units\.js|temp_display_unit|°F/.test(verify));
});
