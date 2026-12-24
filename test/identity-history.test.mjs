// Re-registering an erase-flashed board keeps its old identity key, so older
// shipments (which carry the old key on-chain) still link their readings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { onRequestGet } from "../functions/api/devices/identity.js";

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("schema/device_identity.sql", "utf8").replace(/ALTER TABLE deployment_events[^;]*;/, ""));
  db.exec(readFileSync("schema/device_identity_v2.sql", "utf8"));
  db.exec(readFileSync("schema/device_identity_history.sql", "utf8"));
  db.exec(readFileSync("schema/device_identity_history.sql", "utf8"));   // idempotent
  return db;
}
const d1 = (db) => ({ prepare: (sql) => { let a = []; const st = {
  bind: (...x) => { a = x; return st; },
  first: async () => db.prepare(sql).get(...a) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...a) }),
}; return st; } });
const register = (db, pub) => db.prepare(
  `INSERT INTO device_identity (serial, identity_pub, device_key, device_id, registered_by, registered_at)
   VALUES ('288485385e74', ?, 'k', 'lilygo-gw-01', 'authority:mainnet:x', datetime('now'))
   ON CONFLICT(serial) DO UPDATE SET identity_pub=excluded.identity_pub, device_key=excluded.device_key,
     device_id=excluded.device_id, registered_by=excluded.registered_by, registered_at=excluded.registered_at`).run(pub);

test("replacing a device's identity key keeps the old one; same key again adds nothing", () => {
  const db = setup();
  register(db, "OLD");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM device_identity_history").get().n, 0);
  register(db, "NEW");
  register(db, "NEW");
  register(db, "NEWER");
  assert.deepEqual(db.prepare("SELECT identity_pub FROM device_identity_history ORDER BY rowid").all().map((r) => r.identity_pub), ["OLD", "NEW"]);
  assert.equal(db.prepare("SELECT identity_pub FROM device_identity").get().identity_pub, "NEWER");
});

test("GET /api/devices/identity returns the current key and the previous ones", async () => {
  const db = setup();
  register(db, "OLD");
  register(db, "NEW");
  const res = await onRequestGet({ env: { WAITLIST_DB: d1(db) }, request: new Request("https://x/api/devices/identity?serial=288485385e74") });
  assert.deepEqual(await res.json(), { serial: "288485385e74", identity_pub: "NEW", previous_identity_pubs: ["OLD"] });
});
