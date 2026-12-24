import { test } from "node:test";
import assert from "node:assert/strict";
import { stripSvg, proofKey, proofAt, axis, medianInterval, VERDICT_LOOK } from "../public/shared/proof-strip.js";

const H = 3600;
const ps = [
  { time: 0, verdict: "compliant" }, { time: H, verdict: "excursion" },
  { time: 2 * H, verdict: "integrity" }, { time: 3 * H, verdict: "device_missing" },
];

test("one bar per proof, in its verdict's colour; integrity is purple", () => {
  const svg = stripSvg(ps, axis({ t0: 0, t1: 3 * H * 1000 }), H);
  for (const v of ["compliant", "excursion", "integrity", "device_missing"]) assert.ok(svg.includes('fill="' + VERDICT_LOOK[v].color + '"'), v);
  assert.equal(VERDICT_LOOK.integrity.color, "#a259ff");
  assert.equal((svg.match(/<rect /g) || []).length, 1 + ps.length);   // frame + bars
  assert.ok(!/NaN/.test(svg));
});

test("legend always lists every state, with short labels", () => {
  const k = proofKey(true);
  for (const l of ["✓ Compliant", "✕ Excursion", "✕ Integrity event", "! Device not reporting", "No proof"]) assert.ok(k.includes(l), l);
  assert.ok(!/all devices responded|device fault/i.test(k));
  assert.ok(proofKey(false).includes("Compliant reading"));
});

test("hover finds the proof for a time, none between proofs", () => {
  assert.equal(medianInterval(ps), H);
  assert.equal(proofAt(ps, (H + 60) * 1000, H).verdict, "excursion");
  const gap = [{ time: 0, verdict: "compliant" }, { time: 10 * H, verdict: "compliant" }];
  assert.equal(proofAt(gap, 5 * H * 1000, H), null);   // hours with no proof
});
