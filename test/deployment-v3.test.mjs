/**
 * April Gate — config v3.0 (Shipment / Long term monitoring) and the shared
 * validation rules. Expected strings and hashes are hand-computed and pinned;
 * do not regenerate them from the implementation.
 *
 * Run:  npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalConfigString, configCommitmentHex } from "../public/shared/shipment-config.js";
import {
  validateDeploymentFields,
  validatePrivateProvisioning,
} from "../public/shared/deployment-options.js";

const ID = "EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq";

const SHIP = {
  version: "v3.0", type: "shipment", shipment_id: ID, name: "Vaccine Lot 88", tier: "Assured",
  temp_c_min: 2, temp_c_max: 8, num_devices: 4, reading_interval_min: 15, anchor_cadence: "hourly",
  estimated_duration: "2_4d", origin: "Chicago", destination: "Denver", notes: "handle cold",
  traceability_lot_code: "LOT-88", product: "", quantity: null,
};
const SHIP_STRING =
  '{"version":"v3.0","type":"shipment","shipment_id":"EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",' +
  '"name":"Vaccine Lot 88","tier":"Assured","temp_c_min":2,"temp_c_max":8,"num_devices":4,' +
  '"reading_interval_min":15,"anchor_cadence":"hourly","estimated_duration":"2_4d",' +
  '"origin":"Chicago","destination":"Denver","notes":"handle cold","traceability_lot_code":"LOT-88"}';
const SHIP_SHA256 = "e79102f90a21981ff10e3bb92d4f26341350fd59ce012cf42c5f639c1b12d18a";

const MON = {
  version: "v3.0", type: "long_term_monitoring", shipment_id: ID, name: "NE cold room", tier: "Essential",
  temp_c_min: -25, temp_c_max: -15, num_devices: 1, reading_interval_min: 5, anchor_cadence: "daily",
  deployment_location: "Chicago warehouse", mobility: "travels", gps_policy: "always_on", notes: "",
};
const MON_STRING =
  '{"version":"v3.0","type":"long_term_monitoring","shipment_id":"EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",' +
  '"name":"NE cold room","tier":"Essential","temp_c_min":-25,"temp_c_max":-15,"num_devices":1,' +
  '"reading_interval_min":5,"anchor_cadence":"daily","deployment_location":"Chicago warehouse",' +
  '"mobility":"travels","gps_policy":"always_on","notes":""}';
const MON_SHA256 = "7559f62567228644da73a85da3479e779fe2dd918c51b7e0447f4b47297c7929";

test("v3.0 shipment canonicalizes to the pinned string and hash", async () => {
  assert.equal(canonicalConfigString(SHIP), SHIP_STRING);
  assert.equal(await configCommitmentHex(SHIP), SHIP_SHA256);
  assert.equal(createHash("sha256").update(SHIP_STRING, "utf8").digest("hex"), SHIP_SHA256);
});

test("v3.0 monitor canonicalizes to the pinned string and hash", async () => {
  assert.equal(canonicalConfigString(MON), MON_STRING);
  assert.equal(await configCommitmentHex(MON), MON_SHA256);
  assert.equal(createHash("sha256").update(MON_STRING, "utf8").digest("hex"), MON_SHA256);
});

test("v3.0 key order does not change the commitment", async () => {
  assert.equal(await configCommitmentHex(Object.fromEntries(Object.entries(MON).reverse())), MON_SHA256);
});

test("v3.0 requires a known type and every field of that type", () => {
  assert.throws(() => canonicalConfigString({ ...MON, type: "warehouse" }), /type/);
  for (const k of ["reading_interval_min", "anchor_cadence", "deployment_location", "mobility", "gps_policy"]) {
    const d = { ...MON }; delete d[k];
    assert.throws(() => canonicalConfigString(d), new RegExp(k));
  }
  const s = { ...SHIP }; delete s.estimated_duration;
  assert.throws(() => canonicalConfigString(s), /estimated_duration/);
});

test("private provisioning never enters the config hash", async () => {
  const withPrivate = {
    ...MON,
    private_provisioning: { operator: { email: "a@b.co" }, wifi: [{ ssid: "x", password: "secret123" }] },
    wifi: [{ ssid: "x", password: "secret123" }], operator_email: "a@b.co", wifi_password: "secret123",
  };
  assert.equal(canonicalConfigString(withPrivate), MON_STRING);
  assert.equal(await configCommitmentHex(withPrivate), MON_SHA256);
});

test("traceability fields are not part of a monitor's config", async () => {
  assert.equal(await configCommitmentHex({ ...MON, traceability_lot_code: "LOT-1" }), MON_SHA256);
});

// ── Shared validation (enforced server-side in create.js) ──

const shipIn = { temp_c_min: 2, temp_c_max: 8, reading_interval_min: 15, anchor_cadence: "hourly", estimated_duration: "2_4d" };
const monIn = { temp_c_min: 2, temp_c_max: 8, reading_interval_min: 60, anchor_cadence: "daily",
                deployment_location: "Lab 3", mobility: "stays_put" };

test("valid inputs pass and GPS policy is derived from mobility", () => {
  assert.ok(validateDeploymentFields("shipment", shipIn).ok);
  const stays = validateDeploymentFields("long_term_monitoring", monIn);
  assert.equal(stays.fields.gps_policy, "at_install_then_on_command");
  const travels = validateDeploymentFields("long_term_monitoring", { ...monIn, mobility: "travels", gps_policy: "disabled" });
  assert.equal(travels.fields.gps_policy, "always_on", "client-supplied gps_policy is ignored");
});

test("temperature rules: min < max, both within −80..+80 °C", () => {
  for (const [a, b] of [[8, 2], [5, 5], [-81, 0], [0, 81]]) {
    assert.equal(validateDeploymentFields("shipment", { ...shipIn, temp_c_min: a, temp_c_max: b }).ok, false, `${a}..${b}`);
  }
});

test("only the listed intervals, cadences and durations are accepted, per type", () => {
  assert.equal(validateDeploymentFields("shipment", { ...shipIn, reading_interval_min: 10 }).ok, false);
  assert.equal(validateDeploymentFields("shipment", { ...shipIn, anchor_cadence: "weekly" }).ok, false, "weekly is no longer offered");
  assert.equal(validateDeploymentFields("long_term_monitoring", { ...monIn, anchor_cadence: "weekly" }).ok, false, "weekly: 168 readings at 1 h");
  assert.equal(validateDeploymentFields("shipment", { ...shipIn, anchor_cadence: "immediate" }).ok, false);
  assert.equal(validateDeploymentFields("shipment", { ...shipIn, estimated_duration: "5d" }).ok, false);
  assert.equal(validateDeploymentFields("long_term_monitoring", { ...monIn, deployment_location: " " }).ok, false);
  assert.equal(validateDeploymentFields("long_term_monitoring", { ...monIn, mobility: "flies" }).ok, false);
  assert.equal(validateDeploymentFields("warehouse", shipIn).ok, false);
});

test("operator info is entirely optional; only entered values are format-checked", () => {
  assert.ok(validatePrivateProvisioning("shipment", {}).ok);
  assert.ok(validatePrivateProvisioning("long_term_monitoring", { operator: {} }).ok);
  assert.ok(validatePrivateProvisioning("shipment", { operator: { name: "Jo" } }).ok);
  assert.ok(validatePrivateProvisioning("shipment", { operator: { email: "jo@x.co" } }).ok);
  assert.ok(validatePrivateProvisioning("shipment", { operator: { phone: "+1 312 555 0100" } }).ok);
  assert.equal(validatePrivateProvisioning("shipment", { operator: { email: "nope" } }).ok, false);
});

test("WiFi is never accepted by the server, for either type", () => {
  const op = { operator: { email: "jo@x.co" } };
  for (const type of ["shipment", "long_term_monitoring"]) {
    const r = validatePrivateProvisioning(type, { ...op, wifi: [{ ssid: "Lab", password: "longenough" }] });
    assert.equal(r.ok, false);
    assert.match(r.error, /device itself/);
    assert.equal(validatePrivateProvisioning(type, { ...op, wifi: [{ ssid: "Lab" }] }).ok, false);
  }
  // Empty rows or no WiFi at all are fine — and the result never carries WiFi.
  const ok = validatePrivateProvisioning("long_term_monitoring", { ...op, wifi: [{ ssid: "", password: "" }] });
  assert.ok(ok.ok);
  assert.equal("wifi" in ok, false);
});
