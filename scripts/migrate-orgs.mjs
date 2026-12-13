#!/usr/bin/env node
/**
 * April Gate — create the launch organizations and move existing data into
 * April Gate Demo. Idempotent: re-running changes nothing. Prints counts
 * before and after. Run AFTER schema/auth_orgs.sql.
 *
 *   node scripts/migrate-orgs.mjs [--remote] \
 *     --demo org_… [--arc org_…] [--spaceshack org_…]
 *
 * --demo is required (existing shipments move there). ARC and Space Shack can
 * be added later by re-running with their IDs.
 *
 * The org_… IDs come from the WorkOS dashboard (staging now, production after
 * the move to aprilgate.tech). Local D1 by default; --remote for production;
 * --persist-to <dir> for a throwaway local database (scripts/auth-e2e.mjs).
 *
 * What it does:
 *   1. upserts the three organizations (workos_org_id → name, status)
 *   2. assigns every shipment with no organization to April Gate Demo
 *   3. gives deployment_private / deployment_events rows their shipment's org
 * It never moves a shipment that already has an organization, and never
 * touches the waitlist tables.
 */
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const remote = args.includes("--remote");
const persistTo = opt("--persist-to");
const ORGS = [
  { flag: "--demo", name: "April Gate Demo", status: "demo" },
  { flag: "--arc", name: "ARC", status: "pilot" },
  { flag: "--spaceshack", name: "Space Shack", status: "pilot" },
];
const die = (m) => { console.error("✗ " + m); process.exit(1); };
for (const o of ORGS) {
  o.id = opt(o.flag);
  if (o.id == null && o.flag !== "--demo") continue;
  if (!o.id || !/^org_[A-Za-z0-9]{10,40}$/.test(o.id)) die(`${o.flag} needs a WorkOS organization ID (org_…).`);
}
const GIVEN = ORGS.filter((o) => o.id);
if (new Set(GIVEN.map((o) => o.id)).size !== GIVEN.length) die("The organization IDs must differ.");

const d1 = (sql) => JSON.parse(execFileSync("npx",
  ["wrangler", "d1", "execute", "aprilgate-waitlist", remote ? "--remote" : "--local",
   ...(persistTo && !remote ? ["--persist-to", persistTo] : []), "--json", "--command", sql],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
const one = (sql) => d1(sql)[0].results;
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

function counts(label) {
  const [r] = one(`SELECT
      (SELECT COUNT(*) FROM shipments) AS shipments,
      (SELECT COUNT(*) FROM shipments WHERE org_id IS NULL) AS shipments_no_org,
      (SELECT COUNT(*) FROM deployment_private WHERE org_id IS NULL) AS private_no_org,
      (SELECT COUNT(*) FROM deployment_events WHERE org_id IS NULL) AS events_no_org,
      (SELECT COUNT(*) FROM signups) AS waitlist_signups`);
  const per = one(`SELECT o.name, COUNT(s.shipment_id) AS n FROM organizations o
                   LEFT JOIN shipments s ON s.org_id = o.id GROUP BY o.id ORDER BY o.id`);
  console.log(`\n${label} (${remote ? "PRODUCTION" : "local"}):`);
  console.log("  " + JSON.stringify(r));
  for (const p of per) console.log(`  ${p.name}: ${p.n} shipment(s)`);
  return r;
}

const before = counts("Before");
for (const o of GIVEN) {
  d1(`INSERT INTO organizations (workos_org_id, name, status) VALUES (${q(o.id)}, ${q(o.name)}, ${q(o.status)})
      ON CONFLICT(workos_org_id) DO UPDATE SET name = excluded.name, status = excluded.status`);
}
const demo = q(ORGS[0].id);
d1(`UPDATE shipments SET org_id = (SELECT id FROM organizations WHERE workos_org_id = ${demo}) WHERE org_id IS NULL`);
d1(`UPDATE deployment_private SET org_id = (SELECT org_id FROM shipments s WHERE s.shipment_id = deployment_private.shipment_id) WHERE org_id IS NULL`);
d1(`UPDATE deployment_events SET org_id = (SELECT org_id FROM shipments s WHERE s.shipment_id = deployment_events.shipment_id) WHERE org_id IS NULL`);
const after = counts("After");

if (after.shipments !== before.shipments || after.waitlist_signups !== before.waitlist_signups) die("Row counts changed — investigate.");
if (after.shipments_no_org !== 0) die(`${after.shipments_no_org} shipment(s) still have no organization.`);
console.log("\n✓ Done. Re-running is safe and changes nothing.");
