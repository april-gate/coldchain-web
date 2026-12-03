#!/usr/bin/env node
/**
 * Fill in Subresource Integrity hashes on the provisioning-key pages.
 *
 * Every <script src> and <link rel="modulepreload" href> with an `integrity`
 * attribute in PAGES gets sha384 of the file it points to (under public/).
 * Run after editing any of those scripts:   node scripts/sri.mjs
 * test/sri.test.mjs fails if a hash is stale.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../public", import.meta.url));
export const PAGES = ["operator/new-shipment.html", "operator/device-setup.html"];
const TAG = /<(script|link)\b([^>]*?)\b(src|href)="(\/[^"]+)"([^>]*?)\bintegrity="[^"]*"/g;

export const sri = (path) =>
  "sha384-" + createHash("sha384").update(readFileSync(ROOT + path)).digest("base64");

export function withIntegrity(html) {
  return html.replace(TAG, (_m, tag, pre, attr, path, post) =>
    `<${tag}${pre}${attr}="${path}"${post}integrity="${sri(path)}"`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const page of PAGES) {
    const file = `${ROOT}/${page}`;
    const before = readFileSync(file, "utf8");
    const after = withIntegrity(before);
    if (after !== before) { writeFileSync(file, after); console.log("updated", page); }
    else console.log("up to date", page);
  }
}
