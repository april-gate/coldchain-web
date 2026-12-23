#!/usr/bin/env bash
# April Gate — refresh the staging database (coldchain-staging) from the live data.
#
#   scripts/refresh-staging-db.sh                     # export production now, then copy
#   scripts/refresh-staging-db.sh prod-snapshot-X.sql # copy an export you already have
#
# 1. Exports aprilgate-waitlist (production; READ ONLY — note D1 pauses queries
#    on the database while an export runs, so prefer a quiet moment, or pass an
#    existing export).
# 2. Reorders the dump so `organizations` comes before the tables that
#    reference it (scripts/reorder-d1-dump.mjs); D1 refuses the raw order.
# 3. Empties coldchain-staging (drops every table, index and trigger) and loads
#    the copy.
# Never writes to production. The snapshot holds customer data: it stays out of
# git (.gitignore: prod-snapshot*.sql) and should be deleted when not needed.
# After a refresh, re-run the migration on staging:
#   node scripts/migrate-network.mjs --db coldchain-staging --remote --env preview
set -euo pipefail
cd "$(dirname "$0")/.."

PROD_DB=aprilgate-waitlist
STAGING_DB=coldchain-staging
SNAP="${1:-prod-snapshot-$(date +%Y-%m-%d-%H%M).sql}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

if [ -z "${1:-}" ]; then
  echo "→ exporting $PROD_DB (read-only) to $SNAP"
  npx wrangler d1 export "$PROD_DB" --remote --output="$SNAP"
else
  [ -f "$SNAP" ] || { echo "✗ no such file: $SNAP" >&2; exit 1; }
  echo "→ using existing export $SNAP"
fi

node scripts/reorder-d1-dump.mjs "$SNAP" "$TMP/staging.sql"

stg() { npx wrangler d1 execute "$STAGING_DB" --remote --env preview --yes "$@"; }
echo "→ emptying $STAGING_DB"
stg --json --command "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND type IN ('table','trigger','view')" \
  | node -e '
      const rows = JSON.parse(require("fs").readFileSync(0, "utf8"))[0].results;
      const order = { trigger: 0, view: 1, table: 2 };
      rows.sort((a, b) => order[a.type] - order[b.type]);
      process.stdout.write("PRAGMA defer_foreign_keys = TRUE;\n" + rows.map((r) => `DROP ${r.type.toUpperCase()} IF EXISTS "${r.name}";`).join("\n") + "\n");
    ' > "$TMP/drop.sql"
if grep -q DROP "$TMP/drop.sql"; then stg --file "$TMP/drop.sql" > /dev/null; fi

echo "→ loading the copy into $STAGING_DB"
stg --file "$TMP/staging.sql" > /dev/null
stg --json --command "SELECT (SELECT COUNT(*) FROM shipments) AS shipments, (SELECT COUNT(*) FROM organizations) AS organizations, (SELECT COUNT(*) FROM readings) AS readings" \
  | node -e 'console.log("✓ staging now holds", JSON.stringify(JSON.parse(require("fs").readFileSync(0, "utf8"))[0].results[0]))'
