// Public-site SEO invariants (Website Quick Wins A6–A8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const pub = (f) => new URL("../public/" + f, import.meta.url);
const read = (f) => readFileSync(pub(f), "utf8");
const decode = (t) => t.replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').trim();
const PAGES = ["index", "how-it-works", "team", "waitlist", "sources", "verify"];

test("index JSON-LD FAQ matches the visible FAQ exactly, and has no price", () => {
  const html = read("index.html");
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  const faq = ld["@graph"].find((n) => n["@type"] === "FAQPage").mainEntity
    .map((q) => [q.name, q.acceptedAnswer.text]);
  const visible = [...html.matchAll(/<h3 class="faq-q">([\s\S]*?)<\/h3>\s*<p class="faq-a">([\s\S]*?)<\/p>/g)]
    .map((m) => [decode(m[1]), decode(m[2])]);
  assert.ok(visible.length >= 3);
  assert.deepEqual(faq, visible);
  assert.ok(!JSON.stringify(ld).includes('"offers"'), "Product must have no offers/price");
});

test("every public page has canonical, Open Graph and Twitter tags", () => {
  for (const p of PAGES) {
    const html = read(p + ".html");
    for (const tag of ['rel="canonical"', 'property="og:title"', 'property="og:description"', 'property="og:url"',
      'property="og:image"', 'property="og:type"', 'property="og:site_name"', 'name="twitter:card"',
      'name="twitter:title"', 'name="twitter:description"', 'name="twitter:image"']) {
      assert.ok(html.includes(tag), `${p}: missing ${tag}`);
    }
  }
  assert.ok(existsSync(pub("og-image.png")));
});
