import { test } from "node:test";
import assert from "node:assert/strict";
import { gpsJson } from "../functions/api/ingest.js";

test("gpsJson stores the object verbatim, ignores anything else", () => {
  const fix = { fix: true, lat: 40.712776, lon: -74.005974, alt_m: 12.3, hdop: 0.9, sats: 8 };
  assert.deepEqual(JSON.parse(gpsJson(fix)), fix);
  assert.equal(gpsJson({ fix: false, reason: "timeout" }), '{"fix":false,"reason":"timeout"}');
  for (const v of [undefined, null, "40.7,-74.0", 5, [1, 2], true]) assert.equal(gpsJson(v), null);
  assert.equal(gpsJson({ junk: "x".repeat(2000) }), null);
});
