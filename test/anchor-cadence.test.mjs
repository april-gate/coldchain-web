// Anchor cadence limits: one shared rule for the New Deployment form and
// POST /api/shipments/create (public/shared/deployment-options.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  validateDeploymentFields, cadenceAllowed, allowedCadences, defaultCadence,
  anchorEstimate, anchorSummary, fmtDuration, cadenceRangeMessage, CADENCE_LABELS,
  MAX_PROOFS_PER_TX, MIN_READINGS_PER_ANCHOR, MAX_READINGS_PER_ANCHOR,
} from "../public/shared/deployment-options.js";

const ship = (interval, cadence) => validateDeploymentFields("shipment",
  { temp_c_min: 2, temp_c_max: 8, reading_interval_min: interval, anchor_cadence: cadence, estimated_duration: "2_4d" });
const mon = (interval, cadence) => validateDeploymentFields("long_term_monitoring",
  { temp_c_min: 2, temp_c_max: 8, reading_interval_min: interval, anchor_cadence: cadence,
    deployment_location: "Lab 3", mobility: "stays_put" });
const values = (iv) => allowedCadences(iv).map((c) => c.value);

test("the numbers: 20 proofs per transaction, 4 to 30 readings per cadence", () => {
  assert.equal(MAX_PROOFS_PER_TX, 20);
  assert.equal(MIN_READINGS_PER_ANCHOR, 4);
  assert.equal(MAX_READINGS_PER_ANCHOR, 30);
});

test("5 min + six_hour is refused; the message names the shortest and longest allowed", () => {
  const r = ship(5, "six_hour");
  assert.equal(r.ok, false);
  assert.equal(r.field, "cadence");
  assert.equal(r.error, "With 5 min readings, anchor at least every 1 hour to 2 hours, or every reading.");
  assert.equal(mon(5, "six_hour").ok, false, "same rule for monitors");
});

test("15 min + six_hour is accepted: about every 5 hours, about 5 transactions a day", () => {
  assert.ok(ship(15, "six_hour").ok);
  const e = anchorEstimate("six_hour", 15);
  assert.equal(e.everySec, 5 * 3600);
  assert.equal(e.txPerDay, 4.8);
  assert.equal(anchorSummary("six_hour", 15), "Anchored on chain about every 5 hours, about 5 transactions a day.");
});

test("1 h + daily is accepted: about every 20 hours", () => {
  assert.ok(mon(60, "daily").ok);
  assert.equal(anchorEstimate("daily", 60).everySec, 20 * 3600);
  assert.equal(anchorSummary("daily", 60), "Anchored on chain about every 20 hours, about 1 transaction a day.");
});

test("exactly 4 readings is allowed (15 min + hourly); fewer is refused", () => {
  assert.ok(ship(15, "hourly").ok);
  assert.ok(!cadenceAllowed("hourly", 30), "2 readings");
  assert.match(ship(30, "hourly").error, /^With 30 min readings, anchor at least every 2 hours to 12 hours, or every reading\.$/);
  assert.equal(anchorEstimate("hourly", 15).txPerDay, 24, "4 proofs a transaction: 24 a day");
});

test("per_reading is accepted at every interval, only as its own labelled choice", () => {
  for (const iv of [5, 15, 30, 60]) {
    assert.ok(ship(iv, "per_reading").ok, iv + " min");
    assert.ok(values(iv).includes("per_reading"));
  }
  const pr = allowedCadences(15).find((c) => c.value === "per_reading");
  assert.match(pr.label, /one transaction per reading: highest cost/);
  assert.deepEqual(anchorEstimate("per_reading", 15), { everySec: 900, txPerDay: 96 });
});

test("choices offered per interval (30 readings is the upper bound, included)", () => {
  assert.deepEqual(values(5), ["hourly", "two_hour", "per_reading"]);
  assert.deepEqual(values(15), ["hourly", "two_hour", "four_hour", "six_hour", "per_reading"]);
  assert.deepEqual(values(30), ["two_hour", "four_hour", "six_hour", "twelve_hour", "per_reading"]);
  assert.deepEqual(values(60), ["four_hour", "six_hour", "twelve_hour", "daily", "per_reading"]);
  assert.ok(!values(60).includes("weekly"), "weekly is never offered with these intervals");
});

test("default: the type's preference when allowed, else the longest allowed batch", () => {
  assert.equal(defaultCadence("shipment", 15), "hourly");
  assert.equal(defaultCadence("shipment", 60), "daily");
  assert.equal(defaultCadence("long_term_monitoring", 60), "daily");
  assert.equal(defaultCadence("long_term_monitoring", 15), "six_hour");
  assert.equal(defaultCadence("long_term_monitoring", 5), "two_hour");
});

test("existing shipments outside the rule only get the real figure (Space Shuttle Pilot Test: 5 min, six_hour)", () => {
  assert.equal(anchorEstimate("six_hour", 5).everySec, 100 * 60);
  assert.equal(anchorSummary("six_hour", 5), "Anchored on chain about every 1 h 40 min, about 14 transactions a day.");
  assert.equal(anchorEstimate("weekly", 60).everySec, 20 * 3600, "weekly monitors too");
  assert.equal(CADENCE_LABELS.weekly, "7 days");
  assert.equal(anchorSummary("immediate", 5), "", "unknown cadence: no figure");
  assert.equal(anchorSummary("hourly", undefined), "");
});

test("durations read naturally", () => {
  assert.equal(fmtDuration(300), "5 min");
  assert.equal(fmtDuration(3600), "1 hour");
  assert.equal(fmtDuration(7200), "2 hours");
  assert.equal(fmtDuration(6000), "1 h 40 min");
  assert.equal(cadenceRangeMessage(60), "With 60 min readings, anchor at least every 4 hours to 24 hours, or every reading.");
});

test("form, server and pages share the rule; no em-dashes in the new text", () => {
  const form = readFileSync("public/operator/new-shipment.js", "utf8");
  assert.match(form, /allowedCadences, defaultCadence, anchorSummary/);
  assert.match(form, /el\("interval"\)\.addEventListener\("change", fillCadences\)/);
  assert.match(readFileSync("public/operator/new-shipment.html", "utf8"), /Anchor at least every/);
  assert.match(readFileSync("functions/api/shipments/create.js", "utf8"), /validateDeploymentFields/);
  assert.match(readFileSync("public/operator/shipment.html", "utf8"), /import\("\/shared\/deployment-options\.js"\)/);
  assert.match(readFileSync("public/operator/dashboard.html", "utf8"), /import\("\/shared\/deployment-options\.js"\)/);
  const src = readFileSync("public/shared/deployment-options.js", "utf8");
  for (const fn of [cadenceRangeMessage(5), anchorSummary("six_hour", 5), ...allowedCadences(15).map((c) => c.label)]) {
    assert.ok(!fn.includes("—"), fn);
  }
  assert.ok(src.includes("ANCHOR_CADENCE_SECS"), "points at the firmware's name table");
});
