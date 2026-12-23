#!/usr/bin/env node
/**
 * April Gate — Solana network per shipment (Claude_Code_Instructions_Web_Network_Per_Shipment_2026-12-18 §1).
 *
 *   node scripts/migrate-network.mjs --db <database> (--local | --remote) [--env preview]
 *        [--persist-to <dir>] [--test org_…] [--report-only]
 *
 * --db is required and never defaulted: run it on coldchain-staging first,
 * on aprilgate-waitlist (production) only after staging has passed.
 * --test is the WorkOS organization ID of April Gate Test; needed the first
 * time (to create it), optional afterwards.
 * --report-only prints the distinct blockchain_url values and stops.
 *
 * Steps (each one reports how many rows it changed; a second run changes nothing):
 *   1. Report the distinct shipments.blockchain_url values. Anything other
 *      than the public devnet address (with or without a trailing slash) or an
 *      already-converted 'devnet'/'mainnet' STOPS the migration, before any write.
 *   2. Fingerprint every shipment's config, commitment, nonce, create
 *      signature, program and organization (sha256), to prove afterwards that
 *      none of it changed. Nothing on-chain is touched.
 *   3. Convert the devnet address to 'devnet'.
 *   4. Add organizations.default_network (CHECK devnet|mainnet, DEFAULT mainnet).
 *   5. Create April Gate Test (status demo: only staff write) if it doesn't exist.
 *   6. default_network: April Gate Test → devnet, every other organization → mainnet.
 *   7. Install the triggers in schema/shipments_network.sql (valid on insert,
 *      immutable on update).
 *   8. Re-check: same row counts, same fingerprints, only devnet/mainnet left.
 *
 * Organization membership (Irina and Nina as `staff` in April Gate Test) lives
 * in WorkOS, not here: add it in the WorkOS dashboard.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const has = (f) => args.includes(f);
const die = (m) => { console.error("\n✗ " + m); process.exit(1); };

const DB = opt("--db");
const remote = has("--remote"), local = has("--local");
const env = opt("--env");
const persistTo = opt("--persist-to");
const testOrgId = opt("--test");
const reportOnly = has("--report-only");
if (!DB) die("--db <database> is required (coldchain-staging first, aprilgate-waitlist only after staging passes).");
if (remote === local) die("Pass exactly one of --local or --remote.");
if (testOrgId && !/^org_[A-Za-z0-9]{10,40}$/.test(testOrgId)) die("--test needs a WorkOS organization ID (org_…).");

export const DEVNET_ADDRESSES = ["https://api.devnet.solana.com", "https://api.devnet.solana.com/"];
export const NETWORK_NAMES = ["devnet", "mainnet"];
const TEST_ORG = "April Gate Test";
const TRIGGERS = fileURLToPath(new URL("../schema/shipments_network.sql", import.meta.url));

const base = ["wrangler", "d1", "execute", DB, remote ? "--remote" : "--local",
  ...(env ? ["--env", env] : []), ...(persistTo && local ? ["--persist-to", persistTo] : []), "--json"];
const d1 = (extra) => JSON.parse(execFileSync("npx", [...base, ...extra],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
const run = (sql) => d1(["--yes", "--command", sql])[0];
const rows = (sql) => run(sql).results;
// Rows changed = rows RETURNING (local D1 reports no `changes` in meta).
const changed = (sql) => rows(sql + " RETURNING 1 AS x").length;
// A provider URL may carry an API key in its query: never print that part.
const shown = (v) => JSON.stringify(typeof v === "string" ? v.replace(/\?.*$/, "?…(redacted)") : v);
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

const where = `${DB} (${remote ? "REMOTE" : "local"}${env ? ", env " + env : ""})`;
console.log(`Network migration on ${where}`);

// ── 1. distinct values, before anything is written ──
function distinct(label) {
  const r = rows("SELECT blockchain_url AS value, COUNT(*) AS shipments FROM shipments GROUP BY blockchain_url ORDER BY blockchain_url");
  console.log(`\n${label}: distinct shipments.blockchain_url`);
  for (const x of r) console.log(`  ${shown(x.value)}  ×${x.shipments}`);
  if (!r.length) console.log("  (no shipments)");
  return r;
}
const before = distinct("Before");
const unexpected = before.filter((x) => !DEVNET_ADDRESSES.includes(x.value) && !NETWORK_NAMES.includes(x.value));
if (unexpected.length) {
  die("Unexpected blockchain_url value(s): " + unexpected.map((x) => shown(x.value) + " ×" + x.shipments).join(", ") +
      ". Nothing was changed. Decide what they are before migrating.");
}
if (reportOnly) { console.log("\n--report-only: nothing changed."); process.exit(0); }

// ── 2. fingerprints of everything that must not change ──
const FP_COLUMNS = "shipment_id, config_json, config_version, manifest_commitment_hex, nonce_hex, create_sig, authority, program_id, org_id, type";
function fingerprints() {
  const m = new Map();
  for (const r of rows(`SELECT ${FP_COLUMNS} FROM shipments ORDER BY shipment_id`)) {
    m.set(r.shipment_id, createHash("sha256").update(JSON.stringify(r)).digest("hex"));
  }
  return m;
}
const counts = () => rows(`SELECT (SELECT COUNT(*) FROM shipments) AS shipments,
  (SELECT COUNT(*) FROM organizations) AS organizations, (SELECT COUNT(*) FROM readings) AS readings,
  (SELECT COUNT(*) FROM signups) AS signups`)[0];
const fpBefore = fingerprints();
const countsBefore = counts();
console.log("\nCounts: " + JSON.stringify(countsBefore));

// ── 3. convert the devnet address ──
const converted = changed(`UPDATE shipments SET blockchain_url = 'devnet'
  WHERE blockchain_url IN (${DEVNET_ADDRESSES.map(q).join(", ")})`);
console.log(`\n3. devnet address → 'devnet': ${converted} row(s)`);

// ── 4. organizations.default_network ──
const orgCols = rows("PRAGMA table_info(organizations)").map((c) => c.name);
if (!orgCols.includes("default_network")) {
  run(`ALTER TABLE organizations ADD COLUMN default_network TEXT NOT NULL DEFAULT 'mainnet'
       CHECK (default_network IN ('devnet', 'mainnet'))`);
  console.log("4. organizations.default_network: added");
} else {
  console.log("4. organizations.default_network: already present");
}

// ── 5. April Gate Test ──
let created = 0;
let test = rows(`SELECT id, workos_org_id, status FROM organizations WHERE name = ${q(TEST_ORG)}`);
if (test.length > 1) die(`More than one organization is named ${TEST_ORG}.`);
if (test.length && testOrgId && test[0].workos_org_id !== testOrgId) {
  die(`${TEST_ORG} already exists with WorkOS ID ${test[0].workos_org_id}, not ${testOrgId}.`);
}
if (!test.length) {
  if (!testOrgId) die(`${TEST_ORG} doesn't exist yet: pass --test org_… (its WorkOS organization ID). Steps 3–4 are done; re-run is safe.`);
  if (rows(`SELECT id FROM organizations WHERE workos_org_id = ${q(testOrgId)}`).length) {
    die(`WorkOS ID ${testOrgId} already belongs to another organization.`);
  }
  run(`INSERT INTO organizations (workos_org_id, name, status, default_network)
       VALUES (${q(testOrgId)}, ${q(TEST_ORG)}, 'demo', 'devnet')`);
  created = 1;
  test = rows(`SELECT id, workos_org_id, status FROM organizations WHERE name = ${q(TEST_ORG)}`);
  console.log(`5. ${TEST_ORG}: created (id ${test[0].id}, ${testOrgId}, status demo)`);
} else {
  console.log(`5. ${TEST_ORG}: exists (id ${test[0].id}, ${test[0].workos_org_id}, status ${test[0].status})`);
}
const testId = test[0].id;

// ── 6. default networks ──
const toDevnet = changed(`UPDATE organizations SET default_network = 'devnet' WHERE id = ${testId} AND default_network <> 'devnet'`);
const toMainnet = changed(`UPDATE organizations SET default_network = 'mainnet' WHERE id <> ${testId} AND default_network <> 'mainnet'`);
console.log(`6. default_network: ${toDevnet} → devnet (${TEST_ORG}), ${toMainnet} → mainnet (all others)`);

// ── 7. triggers ──
const trigBefore = rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'shipments_network_%'").length;
// Remote --file prints upload progress before its JSON: don't parse it; the count below is the check.
execFileSync("npx", [...base, "--yes", "--file", TRIGGERS], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const trigAfter = rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'shipments_network_%'").length;
console.log(`7. triggers: ${trigAfter - trigBefore} added, ${trigAfter} present`);
if (trigAfter !== 2) die("Expected 2 shipments_network_* triggers.");

// ── 8. re-check ──
const after = distinct("After");
const leftover = after.filter((x) => !NETWORK_NAMES.includes(x.value));
if (leftover.length) die("Values other than devnet/mainnet remain: " + leftover.map((x) => shown(x.value)).join(", "));
const countsAfter = counts();
console.log("Counts: " + JSON.stringify(countsAfter));
for (const k of ["shipments", "readings", "signups"]) {
  if (countsAfter[k] !== countsBefore[k]) die(`Row count of ${k} changed (${countsBefore[k]} → ${countsAfter[k]}).`);
}
const fpAfter = fingerprints();
let same = 0;
for (const [id, h] of fpBefore) { if (fpAfter.get(id) === h) same++; else die(`Shipment ${id} changed beyond blockchain_url.`); }
console.log(`Configs, commitments, nonces, signatures, programs, organizations: ${same}/${fpBefore.size} unchanged.`);
const orgs = rows("SELECT id, name, status, default_network FROM organizations ORDER BY id");
console.log("\nOrganizations:");
for (const o of orgs) console.log(`  ${o.id}  ${o.name}  (${o.status})  default_network=${o.default_network}`);
console.log(`\n✓ Done (${converted + created + toDevnet + toMainnet + (trigAfter - trigBefore)} change(s) this run). Re-running is safe and changes nothing.`);
console.log(`  Reminder: Irina and Nina need the staff role in ${TEST_ORG} in WorkOS.`);
