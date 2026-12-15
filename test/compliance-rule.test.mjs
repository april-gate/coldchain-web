/**
 * Config v3.2: the compliance rule (tier + n_min) is committed in the config,
 * and every reader applies it to each proof's on-chain facts (NR, NC, flag).
 * Expected strings are written out by hand, not generated from the module.
 *
 * Run:  npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  canonicalConfigString, configCommitmentHex, validateComplianceRule,
  complianceRule, ruleText, proofResult,
} from "../public/shared/shipment-config.js";

const ID = "EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq";
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

const V32_SHIPMENT = {
  version: "v3.2", type: "shipment", shipment_id: ID, name: "Manuka Honey", tier: "essential",
  temp_c_min: 15, temp_c_max: 25, num_devices: 5, n_min: 5, reading_interval_min: 5,
  anchor_cadence: "immediate", estimated_duration: "2_4d", origin: "Auckland", destination: "Boston", notes: "",
};
const V32_SHIPMENT_STRING =
  '{"version":"v3.2","type":"shipment","shipment_id":"EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",' +
  '"name":"Manuka Honey","tier":"essential","temp_c_min":15,"temp_c_max":25,"num_devices":5,"n_min":5,' +
  '"reading_interval_min":5,"anchor_cadence":"immediate","estimated_duration":"2_4d",' +
  '"origin":"Auckland","destination":"Boston","notes":""}';

const V32_MONITOR = {
  version: "v3.2", type: "long_term_monitoring", shipment_id: ID, name: "NE cold room", tier: "essential",
  temp_c_min: -25, temp_c_max: -15, num_devices: 2, n_min: 2, reading_interval_min: 5, anchor_cadence: "daily",
  deployment_location: "Chicago warehouse", mobility: "stays_put", gps_policy: "off",
  provisioning_key: "A".repeat(43), notes: "",
};
const V32_MONITOR_STRING =
  '{"version":"v3.2","type":"long_term_monitoring","shipment_id":"EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",' +
  '"name":"NE cold room","tier":"essential","temp_c_min":-25,"temp_c_max":-15,"num_devices":2,"n_min":2,' +
  '"reading_interval_min":5,"anchor_cadence":"daily","deployment_location":"Chicago warehouse",' +
  '"mobility":"stays_put","gps_policy":"off","provisioning_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",' +
  '"notes":""}';

test("v3.2 shipment: canonical string carries tier and n_min and hashes to the commitment", async () => {
  assert.equal(canonicalConfigString(V32_SHIPMENT), V32_SHIPMENT_STRING);
  assert.equal(await configCommitmentHex(V32_SHIPMENT), sha(V32_SHIPMENT_STRING));
  assert.notEqual(await configCommitmentHex({ ...V32_SHIPMENT, n_min: 4 }), await configCommitmentHex(V32_SHIPMENT));
});

test("v3.2 monitor: canonical string carries tier and n_min and hashes to the commitment", async () => {
  assert.equal(canonicalConfigString(V32_MONITOR), V32_MONITOR_STRING);
  assert.equal(await configCommitmentHex(V32_MONITOR), sha(V32_MONITOR_STRING));
});

test("v3.2 without n_min does not canonicalize", () => {
  const missing = { ...V32_SHIPMENT }; delete missing.n_min;
  assert.throws(() => canonicalConfigString(missing), /n_min/);
});

test("Essential with n_min != device count is rejected; other tiers are rejected", () => {
  assert.equal(validateComplianceRule("essential", 5, 5), null);
  assert.match(validateComplianceRule("essential", 4, 5), /n_min must equal/);
  assert.match(validateComplianceRule("essential", 6, 5), /between 1 and/);
  assert.match(validateComplianceRule("essential", 0, 5), /between 1 and/);
  assert.match(validateComplianceRule("essential", 2.5, 5), /whole number/);
  assert.match(validateComplianceRule("assured", 5, 5), /essential/);
});

test("a v3.1 config still loads, hashes to its original commitment, and reads as all N devices", async () => {
  const V31 = {
    version: "v3.1", type: "long_term_monitoring", shipment_id: ID, name: "NE cold room", tier: "Essential",
    temp_c_min: -25, temp_c_max: -15, num_devices: 3, reading_interval_min: 5, anchor_cadence: "daily",
    deployment_location: "Chicago warehouse", mobility: "travels", gps_policy: "always_on",
    provisioning_key: "A".repeat(43), notes: "",
  };
  const V31_STRING =
    '{"version":"v3.1","type":"long_term_monitoring","shipment_id":"EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",' +
    '"name":"NE cold room","tier":"Essential","temp_c_min":-25,"temp_c_max":-15,"num_devices":3,' +
    '"reading_interval_min":5,"anchor_cadence":"daily","deployment_location":"Chicago warehouse",' +
    '"mobility":"travels","gps_policy":"always_on","provisioning_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",' +
    '"notes":""}';
  assert.equal(canonicalConfigString(V31), V31_STRING);
  assert.equal(await configCommitmentHex(V31), sha(V31_STRING));
  const rule = complianceRule(V31);
  assert.deepEqual(rule, { tier: "essential", nMin: 3, devices: 3 });
  assert.equal(ruleText(rule), "Tier Essential: all 3 devices must respond and be compliant");
});

test("the rule reads from a v3.2 config; legacy configs have none", () => {
  const rule = complianceRule(V32_SHIPMENT);
  assert.deepEqual(rule, { tier: "essential", nMin: 5, devices: 5 });
  assert.equal(ruleText(rule), "Tier Essential: all 5 devices must respond and be compliant");
  assert.equal(complianceRule({ version: "v2.0", num_devices: 4 }), null);
});

test("each of the four result lines, from NR / NC / integrity flag", () => {
  const rule = complianceRule(V32_SHIPMENT);
  const r = (reporting, agreeing, integrity) => proofResult({ reporting, agreeing, integrity }, rule);
  assert.deepEqual(r(5, 5, 0), { verdict: "compliant", text: "5 of 5 responded, 5 compliant — compliant" });
  assert.deepEqual(r(5, 4, 0), { verdict: "excursion",
    text: "5 of 5 responded, 4 compliant — not compliant (excursion or device fault)" });
  assert.deepEqual(r(4, 4, 0), { verdict: "device_missing", text: "4 of 5 responded — not compliant (a device didn't report)" });
  assert.equal(r(5, 5, 1).verdict, "integrity");
  assert.match(r(5, 5, 1).text, /not compliant \(integrity event\)$/);
  // A proof made before the flag existed has none: same as 0.
  assert.equal(proofResult({ reporting: 5, agreeing: 5 }, rule).verdict, "compliant");
});
