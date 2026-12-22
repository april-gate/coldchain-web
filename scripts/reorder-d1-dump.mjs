#!/usr/bin/env node
/**
 * Reorder a `wrangler d1 export` dump so it can be imported into another D1.
 *
 *   node scripts/reorder-d1-dump.mjs <in.sql> <out.sql>
 *
 * The export writes tables in creation order, and `organizations` was created
 * after `shipments`, `deployment_private` and `deployment_events`, whose org_id
 * columns reference it. D1 checks foreign keys while importing, so their rows
 * fail with "no such table: main.organizations". This moves the
 * organizations table and its rows right after the leading PRAGMA, before any
 * table that references it. Nothing else changes; every line is kept.
 * Used by scripts/refresh-staging-db.sh.
 */
import { readFileSync, writeFileSync } from "node:fs";

const PARENTS = ["organizations"];
const [, , input, output] = process.argv;
if (!input || !output) { console.error("usage: reorder-d1-dump.mjs <in.sql> <out.sql>"); process.exit(1); }

const lines = readFileSync(input, "utf8").split("\n");
const moved = [], rest = [];
for (let i = 0; i < lines.length; i++) {
  const l = lines[i];
  const create = PARENTS.find((t) => new RegExp(`^CREATE TABLE "?${t}"? \\(`).test(l));
  if (create) {               // the CREATE runs to the first line ending in ");"
    let j = i;
    while (j < lines.length && !/\);\s*$/.test(lines[j])) j++;
    moved.push(...lines.slice(i, j + 1));
    i = j;
    continue;
  }
  if (PARENTS.some((t) => l.startsWith(`INSERT INTO "${t}" `))) { moved.push(l); continue; }
  rest.push(l);
}
if (!moved.length) { console.error("No organizations table in the dump: nothing to reorder."); process.exit(1); }
const at = rest[0] && rest[0].startsWith("PRAGMA") ? 1 : 0;
rest.splice(at, 0, ...moved);
writeFileSync(output, rest.join("\n"));
console.log(`reordered: ${moved.length} line(s) of ${PARENTS.join(", ")} moved to the top (${lines.length} lines in, ${rest.length} out)`);
