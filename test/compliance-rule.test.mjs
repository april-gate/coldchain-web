/**
 * The compliance rule: April Gate sets n_min per tier (Essential: every
 * device), it is NOT a config field. The tier and device count are committed
 * in the config, so every reader derives the same rule and applies it to each
 * proof's on-chain facts (NR, NC, integrity flag).
 *
 * Run:  npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SUPPORTED_CONFIG_VERSIONS, CONFIG_VERSION_FOR, DEFAULT_TIER, canonicalConfigString,
  nMinForTier, complianceRule, ruleText, proofResult,
} from "../public/shared/shipment-config.js";

const ID = "EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq";
const SHIPMENT = {
  version: "v3.0", type: "shipment", shipment_id: ID, name: "Manuka Honey", tier: "Essential",
  temp_c_min: 15, temp_c_max: 25, num_devices: 5, reading_interval_min: 5,
  anchor_cadence: "immediate", estimated_duration: "2_4d", origin: "Auckland", destination: "Boston", notes: "",
};

test("new deployments are Essential, and n_min is not a config field", () => {
  assert.equal(DEFAULT_TIER, "Essential");
  assert.equal(CONFIG_VERSION_FOR.shipment, "v3.0");
  assert.equal(CONFIG_VERSION_FOR.long_term_monitoring, "v3.1");
  assert.ok(!SUPPORTED_CONFIG_VERSIONS.includes("v3.2"));
  // A stray n_min never reaches the hashed string.
  assert.ok(!canonicalConfigString({ ...SHIPMENT, n_min: 3 }).includes("n_min"));
  assert.equal(canonicalConfigString({ ...SHIPMENT, n_min: 3 }), canonicalConfigString(SHIPMENT));
});

test("Essential: n_min = every device", () => {
  assert.equal(nMinForTier("Essential", 5), 5);
  assert.equal(nMinForTier("Essential", 1), 1);
  const rule = complianceRule(SHIPMENT);
  assert.deepEqual(rule, { tier: "Essential", nMin: 5, devices: 5 });
  assert.equal(ruleText(rule), "Tier Essential: all 5 devices must respond and be compliant");
  assert.equal(ruleText(complianceRule({ ...SHIPMENT, num_devices: 1 })), "Tier Essential: the device must respond and be compliant");
});

test("v3.1 monitors and earlier-tier v3.0 shipments read as all N devices; v1/v2 have no rule", () => {
  assert.deepEqual(complianceRule({ version: "v3.1", tier: "Essential", num_devices: 3 }), { tier: "Essential", nMin: 3, devices: 3 });
  assert.deepEqual(complianceRule({ ...SHIPMENT, tier: "Assured", num_devices: 4 }), { tier: "Assured", nMin: 4, devices: 4 });
  assert.equal(complianceRule({ version: "v2.0", num_devices: 4 }), null);
});

test("each of the four result lines, from NR / NC / integrity flag", () => {
  const rule = complianceRule(SHIPMENT);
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
