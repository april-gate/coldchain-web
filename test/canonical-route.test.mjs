/**
 * /api/shipments/canonical (W3): serves the exact hashed string, and refuses a
 * row whose config doesn't hash to its stored commitment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { onRequestGet } from "../functions/api/shipments/canonical.js";
import { canonicalConfigString } from "../public/shared/shipment-config.js";

const MON = {
  version: "v3.1", type: "long_term_monitoring", shipment_id: "MonitorPda111", name: "Lab 3", tier: "Essential",
  temp_c_min: 2, temp_c_max: 8, num_devices: 1, reading_interval_min: 15, anchor_cadence: "daily",
  deployment_location: "Lab", mobility: "stays_put", gps_policy: "at_install_then_on_command",
  provisioning_key: "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc", notes: "",
};
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

// The route runs behind functions/api/_middleware.js, which puts the session in
// data.auth. The fake DB records the query so tests can check it's org-scoped.
const AUTH = { orgId: 7 };
let lastQuery;
function env(row) {
  return { WAITLIST_DB: { prepare: (sql) => ({ bind: (...args) => { lastQuery = { sql, args }; return { first: async () => row }; } }) } };
}
const call = async (row, id = "MonitorPda111", auth = AUTH) => {
  const res = await onRequestGet({ request: new Request("https://x/api/shipments/canonical?id=" + id), env: env(row), data: { auth } });
  return { status: res.status, body: await res.json() };
};

test("the config query is scoped to the session's organization; no organization → no query", async () => {
  lastQuery = null;
  await call(null);
  assert.match(lastQuery.sql, /org_id = \?/);
  assert.deepEqual(lastQuery.args, ["MonitorPda111", 7]);
  lastQuery = null;
  const { status } = await call(null, "MonitorPda111", null);
  assert.equal(status, 500);
  assert.equal(lastQuery, null, "must not query without an organization");
});

test("v3.1 monitor: returned string hashes to the commitment and contains provisioning_key", async () => {
  const pretty = JSON.stringify(Object.fromEntries(Object.entries(MON).reverse()), null, 2);  // stored ≠ canonical text
  const { status, body } = await call({
    shipment_id: "MonitorPda111", type: "long_term_monitoring", config_json: pretty,
    config_version: "v3.1", manifest_commitment_hex: sha(canonicalConfigString(MON)),
  });
  assert.equal(status, 200);
  assert.equal(body.canonical_config, canonicalConfigString(MON));
  assert.equal(sha(body.canonical_config), body.manifest_commitment_hex);
  assert.ok(body.canonical_config.includes('"provisioning_key":"0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc"'));
});

test("a tampered config row is refused, never served as consistent", async () => {
  const tampered = { ...MON, provisioning_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
  const { status } = await call({
    shipment_id: "MonitorPda111", type: "long_term_monitoring", config_json: JSON.stringify(tampered),
    config_version: "v3.1", manifest_commitment_hex: sha(canonicalConfigString(MON)),
  });
  assert.equal(status, 500);
});

test("unknown deployment → 404; no stored config → 404", async () => {
  assert.equal((await call(null)).status, 404);
  assert.equal((await call({ shipment_id: "x", config_json: null })).status, 404);
});
