/**
 * The provisioning-key pages pin every script with Subresource Integrity.
 * If this fails, a script changed: run `node scripts/sri.mjs` and commit.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PAGES, withIntegrity } from "../scripts/sri.mjs";

for (const page of PAGES) {
  test(`${page}: every script has a current integrity hash`, () => {
    const html = readFileSync(new URL(`../public/${page}`, import.meta.url), "utf8");
    assert.equal(html, withIntegrity(html), "stale or empty integrity — run node scripts/sri.mjs");
    const scripts = html.match(/<script\b[^>]*>/g) || [];
    for (const s of scripts) {
      assert.match(s, /\bsrc="\//, `inline script not allowed on ${page}: ${s}`);
      assert.match(s, /integrity="sha384-/, `missing integrity on ${page}: ${s}`);
    }
    assert.ok(!/\son[a-z]+="/i.test(html), `inline event handler on ${page}`);
  });
}
