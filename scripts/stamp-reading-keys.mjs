#!/usr/bin/env node
/**
 * April Gate — keep old identity keys and stamp existing readings with theirs.
 *
 *   node scripts/stamp-reading-keys.mjs --db <name> (--local [--persist-to <dir>] | --remote) [--env preview]
 *        [--keys-from prod-snapshot-YYYY-MM-DD.sql ...] [--rpc https://aprilgate.tech/api/chain/rpc] [--dry-run]
 *
 * 1. device_identity_history + its trigger (schema/device_identity_history.sql), idempotent.
 * 2. readings.device_identity_pub (schema/readings_device_identity.sql), added if missing.
 * 3. --keys-from: identity keys in older exports that the live registry no longer
 *    has (overwritten by a re-registration) go into device_identity_history.
 * 4. Fingerprint every reading (all columns but the new one).
 * 5. For each (shipment, serial) with unstamped readings on the current program:
 *    the serial's known keys (current + history) that are ON that shipment's
 *    Solana record. Exactly one → stamp those rows; none or several → leave
 *    them (the dashboard falls back to the serial). Legacy-program shipments
 *    link by registry serial and are left alone.
 * 6. Re-check the fingerprints: any change beyond the new column stops with an error.
 * Re-running changes nothing. Only the new column and the history table are written.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const all = (k) => args.flatMap((a, i) => (a === k ? [args[i + 1]] : []));
const DB = opt("--db"), env = opt("--env"), persistTo = opt("--persist-to");
const local = args.includes("--local"), remote = args.includes("--remote"), dry = args.includes("--dry-run");
const RPC = (opt("--rpc") || "https://aprilgate.tech/api/chain/rpc").replace(/\/+$/, "");
const CURRENT_PROGRAM_ID = "APRN34enDv9Z92qYjqJTcPfeURxTDQ1hjAZdn5oC6iUP";
const die = (m) => { console.error("✖ " + m); process.exit(1); };
if (!DB || local === remote) die("Usage: --db <name> and exactly one of --local / --remote.");

const base = ["wrangler", "d1", "execute", DB, remote ? "--remote" : "--local",
  ...(env ? ["--env", env] : []), ...(persistTo && local ? ["--persist-to", persistTo] : [])];
const rows = (sql) => JSON.parse(execFileSync("npx", [...base, "--json", "--yes", "--command", sql],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 256 * 1024 * 1024 }))[0].results;
const changed = (sql) => (dry ? 0 : rows(sql + " RETURNING 1 AS x").length);
const file = (f) => execFileSync("npx", [...base, "--yes", "--file", f], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const q = (s) => (s == null ? "NULL" : "'" + String(s).replace(/'/g, "''") + "'");
const compress = (pub) => { const u = Buffer.from(pub, "base64url"); return u.length === 65 && u[0] === 4 ? Buffer.concat([Buffer.from([u[64] & 1 ? 3 : 2]), u.subarray(1, 33)]) : null; };

console.log(`Stamp reading keys on ${DB} (${remote ? "REMOTE" : "local"}${env ? ", env " + env : ""})${dry ? " — dry run" : ""}`);

// 1. history table + trigger
if (!dry) file(fileURLToPath(new URL("../schema/device_identity_history.sql", import.meta.url)));
console.log("1. device_identity_history: " + (dry ? "(dry run)" : "present"));

// 2. readings column
const hasCol = rows("PRAGMA table_info(readings)").some((c) => c.name === "device_identity_pub");
if (!hasCol && !dry) rows("ALTER TABLE readings ADD COLUMN device_identity_pub TEXT");
console.log("2. readings.device_identity_pub: " + (hasCol ? "already present" : dry ? "would be added" : "added"));

// 3. recover overwritten keys from exports
const live = new Map(rows("SELECT serial, identity_pub FROM device_identity").map((r) => [r.serial, r.identity_pub]));
const known = new Set(rows("SELECT serial || ' ' || identity_pub AS k FROM device_identity_history").map((r) => r.k));
const pat = /INSERT INTO "device_identity" \("serial","identity_pub","device_id","registered_at","registered_by"(?:,"device_key")?\) VALUES\('([^']*)','([^']*)',(NULL|'[^']*'),(NULL|'[^']*'),(NULL|'[^']*')(?:,(NULL|'[^']*'))?\)/g;
const lit = (v) => (v == null || v === "NULL" ? null : v.slice(1, -1));
let recovered = 0;
for (const f of all("--keys-from")) {
  for (const m of readFileSync(f, "utf8").matchAll(pat)) {
    const [, serial, pub, did, at, by, dk] = m;
    if (live.get(serial) === pub || known.has(serial + " " + pub)) continue;
    known.add(serial + " " + pub);
    console.log(`   recovered: ${serial} key ${pub.slice(0, 12)}… (registered ${lit(at)}, from ${f})`);
    recovered += changed(`INSERT OR IGNORE INTO device_identity_history (serial, identity_pub, device_key, device_id, registered_at, registered_by)
      VALUES (${q(serial)}, ${q(pub)}, ${q(lit(dk))}, ${q(lit(did))}, ${q(lit(at))}, ${q(lit(by))})`);
  }
}
console.log(`3. old keys recovered into history: ${recovered}`);

// 4. fingerprint
const COLS = "id, shipment_id, device_id, device_serial, proof_count, timestamp, temp_c, ingest_v, sensor_ok, gps_json, received_at, source_ip";
const fingerprint = () => {
  const r = rows(`SELECT ${COLS} FROM readings ORDER BY id`);
  return { n: r.length, hash: createHash("sha256").update(JSON.stringify(r)).digest("hex") };
};
const before = fingerprint();
console.log(`4. readings fingerprint: ${before.n} rows, ${before.hash.slice(0, 16)}…`);

// 5. stamp
const keysOf = new Map();
for (const [s, p] of live) keysOf.set(s, [p]);
for (const r of rows("SELECT serial, identity_pub FROM device_identity_history")) (keysOf.get(r.serial) || keysOf.set(r.serial, []).get(r.serial)).push(r.identity_pub);
const pairs = rows(`SELECT r.shipment_id, s.name, s.blockchain_url AS network, s.program_id, r.device_serial, COUNT(*) AS n
  FROM readings r JOIN shipments s ON s.shipment_id = r.shipment_id
  WHERE r.device_identity_pub IS NULL AND r.device_serial IS NOT NULL GROUP BY r.shipment_id, r.device_serial`);
const accounts = new Map();
async function account(shipment, network) {
  if (!accounts.has(shipment)) {
    const res = await fetch(`${RPC}/${network}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [shipment, { encoding: "base64" }] }) });
    const j = await res.json();
    if (j.error) die(`RPC ${network} for ${shipment}: ${j.error.message}`);
    accounts.set(shipment, j.result && j.result.value ? Buffer.from(j.result.value.data[0], "base64") : null);
  }
  return accounts.get(shipment);
}
let stamped = 0;
console.log("5. stamping:");
for (const p of pairs) {
  const label = `${p.name} / ${p.device_serial} (${p.n} rows)`;
  if (p.program_id !== CURRENT_PROGRAM_ID) { console.log(`   legacy program, left: ${label}`); continue; }
  const data = await account(p.shipment_id, p.network);
  if (!data) { console.log(`   no account on ${p.network}, left: ${label}`); continue; }
  const hits = [...new Set(keysOf.get(p.device_serial) || [])].filter((k) => { const c = compress(k); return c && data.indexOf(c) >= 0; });
  if (hits.length !== 1) { console.log(`   ${hits.length ? "several keys match" : "no known key on the record"}, left: ${label}`); continue; }
  const n = changed(`UPDATE readings SET device_identity_pub = ${q(hits[0])}
    WHERE shipment_id = ${q(p.shipment_id)} AND device_serial = ${q(p.device_serial)} AND device_identity_pub IS NULL`);
  stamped += n;
  console.log(`   stamped ${dry ? "(dry run) " : ""}${n}: ${label} → key ${hits[0].slice(0, 12)}…${live.get(p.device_serial) === hits[0] ? "" : " (previous key)"}`);
}

// 6. re-check
const after = fingerprint();
if (after.n !== before.n || after.hash !== before.hash) die(`Readings changed beyond the new column (${before.n} → ${after.n}, ${before.hash.slice(0, 16)} → ${after.hash.slice(0, 16)}).`);
console.log(`6. readings fingerprint unchanged: ${after.n} rows, ${after.hash.slice(0, 16)}…`);
console.log(`✓ Done: ${recovered} key(s) recovered, ${stamped} reading(s) stamped. Re-running is safe.`);
