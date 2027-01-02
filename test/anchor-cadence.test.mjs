// Anchor cadence limits: one shared rule for the New Deployment form and
// POST /api/shipments/create (public/shared/deployment-options.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  validateDeploymentFields, cadenceAllowed, allowedCadences, defaultCadence,
  cadenceRangeMessage, CADENCE_LABELS,
  MAX_PROOFS_PER_TX, MIN_READINGS_PER_ANCHOR, MAX_READINGS_PER_ANCHOR,
} from "../public/shared/deployment-options.js";

const ship = (interval, cadence) => validateDeploymentFields("shipment",
  { temp_c_min: 2, temp_c_max: 8, reading_interval_min: interval, anchor_cadence: cadence, estimated_duration: "2_4d" });
const mon = (interval, cadence) => validateDeploymentFields("long_term_monitoring",
  { temp_c_min: 2, temp_c_max: 8, reading_interval_min: interval, anchor_cadence: cadence,
    deployment_location: "Lab 3", mobility: "stays_put" });
const values = (iv) => allowedCadences(iv).map((c) => c.value);

test("the numbers: 20 proofs per transaction, 1 to 30 readings per cadence", () => {
  assert.equal(MAX_PROOFS_PER_TX, 20);
  assert.equal(MIN_READINGS_PER_ANCHOR, 1);
  assert.equal(MAX_READINGS_PER_ANCHOR, 30);
});

test("5 min + six_hour is refused; the message names the shortest and longest allowed", () => {
  const r = ship(5, "six_hour");
  assert.equal(r.ok, false);
  assert.equal(r.field, "cadence");
  assert.equal(r.error, "With 5 min readings, choose hourly to every 2 hours, or on every reading.");
  assert.equal(mon(5, "six_hour").ok, false, "same rule for monitors");
});

test("15 min + six_hour and 1 h + daily are accepted", () => {
  assert.ok(ship(15, "six_hour").ok);
  assert.ok(mon(60, "daily").ok);
});

test("never shorter than the reading interval; no fee-waste minimum (30 min + hourly is allowed)", () => {
  assert.ok(ship(15, "hourly").ok);
  assert.ok(ship(30, "hourly").ok, "2 readings per transaction");
  assert.ok(!cadenceAllowed("weekly", 60), "over 30 readings");
  assert.equal(ship(30, "daily").error, "With 30 min readings, choose hourly to twice a day, or on every reading.");
});

test("per_reading is its own labelled choice; at hourly readings Hourly replaces it", () => {
  for (const iv of [5, 15, 30]) {
    assert.ok(ship(iv, "per_reading").ok, iv + " min");
    assert.equal(allowedCadences(iv).at(-1).label, "On every reading (highest cost)");
  }
  assert.equal(ship(60, "per_reading").ok, false, "same as Hourly at hourly readings");
  assert.equal(allowedCadences(60)[0].label, "Hourly (on every reading)");
  assert.ok(ship(60, "hourly").ok);
  assert.equal(ship(60, "per_reading").error, "With hourly readings, choose hourly (on every reading) to daily.");
});

test("choices offered per interval (30 readings is the upper bound, included)", () => {
  assert.deepEqual(values(5), ["hourly", "two_hour", "per_reading"]);
  assert.deepEqual(values(15), ["hourly", "two_hour", "four_hour", "six_hour", "per_reading"]);
  assert.deepEqual(values(30), ["hourly", "two_hour", "four_hour", "six_hour", "twelve_hour", "per_reading"]);
  assert.deepEqual(values(60), ["hourly", "two_hour", "four_hour", "six_hour", "twelve_hour", "daily"]);
  assert.ok(!values(60).includes("weekly"), "weekly is never offered with these intervals");
});

test("default: the type's preference when allowed, else the longest allowed batch", () => {
  assert.equal(defaultCadence("shipment", 15), "hourly");
  assert.equal(defaultCadence("shipment", 60), "daily", "never default to one transaction per reading");
  assert.equal(defaultCadence("long_term_monitoring", 60), "daily");
  assert.equal(defaultCadence("long_term_monitoring", 15), "six_hour");
  assert.equal(defaultCadence("long_term_monitoring", 5), "two_hour");
});

test("labels are approximate and distinct, with no estimate shown", () => {
  assert.deepEqual(allowedCadences(60).map((c) => c.label),
    ["Hourly (on every reading)", "Every 2 hours", "Every 4 hours", "Every 6 hours", "Twice a day", "Daily"]);
  assert.equal(CADENCE_LABELS.hourly, "Hourly");
  assert.equal(CADENCE_LABELS.weekly, "Weekly", "older monitors still display");
  assert.equal(cadenceRangeMessage(60), "With hourly readings, choose hourly (on every reading) to daily.");
  assert.ok(!/cadenceEst|anchorSummary/.test(readFileSync("public/operator/new-shipment.js", "utf8")));
  assert.ok(!/about every/.test(readFileSync("public/operator/shipment.html", "utf8")));
});

test("form, server and pages share the rule; no em-dashes in the new text", () => {
  const form = readFileSync("public/operator/new-shipment.js", "utf8");
  assert.match(form, /allowedCadences, defaultCadence/);
  assert.match(form, /el\("interval"\)\.addEventListener\("change", fillCadences\)/);
  assert.match(readFileSync("public/operator/new-shipment.html", "utf8"), /On-chain proof frequency/);
  assert.match(readFileSync("functions/api/shipments/create.js", "utf8"), /validateDeploymentFields/);
  assert.match(readFileSync("public/operator/shipment.html", "utf8"), /import\("\/shared\/deployment-options\.js"\)/);
  assert.match(readFileSync("public/operator/dashboard.html", "utf8"), /import\("\/shared\/deployment-options\.js"\)/);
  const src = readFileSync("public/shared/deployment-options.js", "utf8");
  for (const fn of [cadenceRangeMessage(5), ...allowedCadences(15).map((c) => c.label)]) {
    assert.ok(!fn.includes("—"), fn);
  }
  assert.ok(src.includes("ANCHOR_CADENCE_SECS"), "points at the firmware's name table");
});
