#!/usr/bin/env node
/**
 * Render public/og-image.png (1200×630), the social-share card for every
 * public page (og:image / twitter:image).
 *
 *   node scripts/og-image.mjs
 *
 * Uses playwright-core with the locally installed Google Chrome (no browser
 * download). Colors are the light theme's tokens from public/theme.css; the
 * headline is the hero's (B2) in Bebas Neue, loaded from Google Fonts.
 * Re-run after changing the hero headline or the logo.
 */
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const logo = "data:image/png;base64," + readFileSync(root + "public/logo.png").toString("base64");
const out = root + "public/og-image.png";

const html = `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Share+Tech+Mono&family=DM+Sans:wght@500&display=block" rel="stylesheet">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 1200px; height: 630px; }
  body {
    background: #dde6f0;
    background-image:
      linear-gradient(rgba(7,90,130,0.05) 1px, transparent 1px),
      linear-gradient(90deg, rgba(7,90,130,0.05) 1px, transparent 1px);
    background-size: 48px 48px;
    font-family: 'DM Sans', sans-serif;
    color: #16293a;
    position: relative;
    overflow: hidden;
  }
  .thermo { position: absolute; left: 72px; right: 0; top: 64px; display: flex; align-items: center; }
  .bulb { width: 22px; height: 22px; border-radius: 50%; background: radial-gradient(circle at 35% 30%, #ff7a70, #ff3b30); box-shadow: 0 0 10px rgba(255,59,48,0.5); flex-shrink: 0; }
  .line { flex: 1; height: 5px; margin-left: -4px; background: linear-gradient(90deg, #ff3b30 0%, #ff8a3d 14%, #ffd166 30%, #4fd6ff 62%, #4fd6ff 100%); }
  .brand { position: absolute; left: 72px; top: 120px; display: flex; align-items: center; gap: 20px; }
  .brand img { width: 72px; height: 72px; border-radius: 10px; }
  .brand span { font-family: 'Share Tech Mono', monospace; font-size: 30px; letter-spacing: 0.18em; color: #075a82; text-transform: uppercase; }
  h1 { position: absolute; left: 72px; top: 232px; white-space: nowrap; font-family: 'Bebas Neue', sans-serif; font-weight: 400; font-size: 116px; line-height: 0.92; letter-spacing: 0.01em; color: #16293a; }
  h1 em { font-style: normal; color: #075a82; display: block; }
  .foot { position: absolute; left: 72px; bottom: 44px; font-family: 'Share Tech Mono', monospace; font-size: 21px; letter-spacing: 0.12em; color: #3a4f64; text-transform: uppercase; }
</style></head><body>
  <div class="thermo"><span class="bulb"></span><span class="line"></span></div>
  <div class="brand"><img src="${logo}" alt=""><span>April Gate</span></div>
  <h1>Settle cold chain disputes<em>with one click.</em></h1>
  <div class="foot">Cold chain proof for food, seafood, pharma and cold storage · aprilgatehq.com</div>
</body></html>`;

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: "networkidle" });
  await page.evaluate(() => document.fonts.ready);
  const missing = await page.evaluate(() => ["Bebas Neue", "Share Tech Mono"].filter(f => !document.fonts.check(`40px "${f}"`)));
  if (missing.length) throw new Error("fonts did not load: " + missing.join(", "));
  await page.screenshot({ path: out, type: "png" });
  console.log("✓ wrote", out);
} finally {
  await browser.close();
}
