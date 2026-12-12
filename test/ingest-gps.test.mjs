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

test("GPS is never exposed: no public code outside ingest mentions it", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const root = new URL("..", import.meta.url).pathname;
  async function* walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) yield* walk(p);
      else if (/\.(js|mjs|ts|html)$/.test(e.name)) yield p;
    }
  }
  const offenders = [];
  for (const dir of ["functions", "public", "src"]) {
    for await (const f of walk(join(root, dir))) {
      if (f.endsWith(join("functions", "api", "ingest.js"))) continue;
      const src = await readFile(f, "utf8");
      if (/gps_json/.test(src.replace(/\/\/[^\n]*/g, ""))) offenders.push(f);
    }
  }
  assert.deepEqual(offenders, []);
});
