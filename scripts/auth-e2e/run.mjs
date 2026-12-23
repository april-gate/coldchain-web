#!/usr/bin/env node
/**
 * End-to-end check of operator sign-in (WorkOS) against a mock WorkOS API.
 *
 *   node scripts/auth-e2e/run.mjs          (npm run test:auth-e2e)
 *
 * Builds a throwaway copy of the project (symlinks, no .dev.vars), creates a
 * fresh local D1 from schema/, seeds legacy demo shipments, runs
 * scripts/migrate-orgs.mjs twice (idempotence), seeds ARC and Space Shack
 * deployments, then starts the mock WorkOS (scripts/auth-e2e/mock-workos.mjs)
 * and `wrangler pages dev`, and walks the acceptance list of
 * CLAUDE_INSTRUCTIONS/Claude_Code_Instructions_Web_WorkOS_SignIn_2026-12-13.md §9.
 * Touches no real WorkOS account and no real database.
 */
import { mkdtempSync, symlinkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { startMock, CLIENT_ID, API_KEY, ORG, USERS } from "./mock-workos.mjs";
import { seal } from "../../server/auth/seal.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const APP_PORT = 8790, MOCK_PORT = 8799;
const APP = `http://127.0.0.1:${APP_PORT}`;
const INGEST_KEY = "e2e-ingest-key";

// ── throwaway project ────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "ag-auth-e2e-"));
for (const f of ["functions", "public", "server", "src", "node_modules", "package.json", "wrangler.toml", "schema", "schema.sql", "scripts"]) {
  if (existsSync(join(ROOT, f))) symlinkSync(join(ROOT, f), join(dir, f));
}
const state = join(dir, "state");
const wr = (args) => execFileSync("npx", ["wrangler", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sql = (command) => JSON.parse(wr(["d1", "execute", "aprilgate-waitlist", "--local", "--persist-to", state, "--json", "--command", command]))[0].results;
const sqlFile = (f) => wr(["d1", "execute", "aprilgate-waitlist", "--local", "--persist-to", state, "--file", f]);

let pass = 0, fail = 0;
const ok = (cond, label, extra = "") => { if (cond) { pass++; console.log("  ✓ " + label); } else { fail++; console.log("  ✗ " + label + (extra ? "  — " + extra : "")); } };
const section = (t) => console.log("\n" + t);

let mock, pages, logs = "";
try {
  section("Database");
  for (const f of ["schema.sql", "schema/loi.sql", "schema/shipments.sql", "schema/shipments_v2.sql", "schema/shipments_v3.sql",
    "schema/shipments_v3_1.sql", "schema/shipments_program_id.sql", "schema/shipments_blockchain_url.sql", "schema/readings.sql", "schema/readings_v2.sql",
    "schema/readings_v3.sql", "schema/readings_v4.sql", "schema/device_identity.sql", "schema/device_identity_v2.sql", "schema/auth_orgs.sql"]) sqlFile(f);
  const PDA = { legacy1: "LegacyDemo1111111111111111111111111111111", legacy2: "LegacyDemo2222222222222222222222222222222",
    arc: "ArcMonitor111111111111111111111111111111111", ss: "SpaceShackShip11111111111111111111111111111" };
  sql(`INSERT INTO signups (full_name, email, company, created_at) VALUES ('Wait List', 'w@example.test', 'W', datetime('now'))`);
  sql(`INSERT INTO shipments (shipment_id, name, tier, num_devices, duration_days) VALUES
       ('${PDA.legacy1}', 'Legacy demo 1', 'Essential', 1, 7), ('${PDA.legacy2}', 'Legacy demo 2', 'Assured', 4, 7)`);
  sql(`INSERT INTO deployment_events (shipment_id, event, device_id, actor) VALUES ('${PDA.legacy1}', 'wifi_updated', 'dev-1', 'operator')`);

  const migrate = () => execFileSync("node", ["scripts/migrate-orgs.mjs", "--persist-to", state, "--demo", ORG.demo, "--arc", ORG.arc, "--spaceshack", ORG.ss],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const out1 = migrate();
  const out2 = migrate();
  const after = (o) => o.slice(o.indexOf("After"));
  ok(/"shipments_no_org":0/.test(out1) && /April Gate Demo: 2 shipment/.test(out1), "migration: both legacy shipments moved to April Gate Demo");
  ok(/"waitlist_signups":1/.test(out1), "migration: waitlist row count unchanged");
  ok(after(out1) === after(out2), "migration: re-running changes nothing");
  ok(sql(`SELECT COUNT(*) n FROM deployment_events WHERE org_id IS NULL`)[0].n === 0, "migration: change-log rows got their shipment's organization");

  const orgId = (w) => sql(`SELECT id FROM organizations WHERE workos_org_id = '${w}'`)[0].id;
  sql(`INSERT INTO shipments (shipment_id, name, tier, num_devices, duration_days, type, org_id) VALUES
       ('${PDA.arc}', 'ARC cold room', 'Essential', 1, 365, 'long_term_monitoring', ${orgId(ORG.arc)}),
       ('${PDA.ss}', 'Space Shack load', 'Essential', 1, 7, 'shipment', ${orgId(ORG.ss)})`);
  sql(`INSERT INTO readings (shipment_id, device_id, temp_c, ingest_v) VALUES ('${PDA.ss}', 'ss-1', 4.0, 2), ('${PDA.arc}', 'arc-1', -18.0, 2)`);

  // Network per shipment: every row above holds the old devnet address (column default).
  const TEST_ORG = "org_01E2ETEST0000000000000000";
  const migrateNet = () => execFileSync("node", ["scripts/migrate-network.mjs", "--db", "aprilgate-waitlist", "--local", "--persist-to", state, "--test", TEST_ORG],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const net1 = migrateNet(), net2 = migrateNet();
  ok(/devnet address → 'devnet': 4 row/.test(net1), "network migration: the 4 devnet addresses became 'devnet'", net1);
  ok(/0 change\(s\) this run/.test(net2), "network migration: re-running changes nothing", net2);
  ok(/4\/4 unchanged/.test(net1), "network migration: configs and commitments unchanged");
  const nets = sql(`SELECT name, default_network FROM organizations ORDER BY id`);
  ok(nets.find((o) => o.name === "April Gate Test")?.default_network === "devnet" &&
     nets.filter((o) => o.name !== "April Gate Test").every((o) => o.default_network === "mainnet"),
     "network migration: April Gate Test → devnet, every other organization → mainnet", JSON.stringify(nets));

  section("Servers");
  mock = await startMock(MOCK_PORT);
  const COOKIE_PASSWORD = "e2e-cookie-password-0123456789-abcdefghij";
  const binds = { WORKOS_API_KEY: API_KEY, WORKOS_CLIENT_ID: CLIENT_ID, WORKOS_REDIRECT_URI: `${APP}/auth/callback`,
    WORKOS_COOKIE_PASSWORD: COOKIE_PASSWORD, WORKOS_API_BASE: `http://127.0.0.1:${MOCK_PORT}`, INGEST_KEY };
  pages = spawn("npx", ["wrangler", "pages", "dev", "--ip", "127.0.0.1", "--port", String(APP_PORT), "--persist-to", state,
    ...Object.entries(binds).flatMap(([k, v]) => ["--binding", `${k}=${v}`])], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  pages.stdout.on("data", (d) => (logs += d)); pages.stderr.on("data", (d) => (logs += d));
  for (let i = 0; i < 90; i++) {
    try { if ((await fetch(APP + "/")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  ok((await fetch(APP + "/")).ok, "local Pages server is up");

  // ── tiny browser: cookie jar + manual redirects ──
  class Browser {
    constructor() { this.jar = new Map(); }
    cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "); }
    take(res) {
      for (const c of res.headers.getSetCookie()) {
        const [pair, ...attrs] = c.split(";"); const i = pair.indexOf("=");
        const name = pair.slice(0, i).trim(), value = pair.slice(i + 1);
        if (attrs.some((a) => /max-age=0/i.test(a.trim())) || value === "") this.jar.delete(name); else this.jar.set(name, value);
      }
    }
    async req(path, opts = {}) {
      const url = path.startsWith("http") ? path : APP + path;
      const headers = { ...(opts.headers || {}) };
      if (url.startsWith(APP) && this.jar.size) headers.Cookie = this.cookieHeader();
      const res = await fetch(url, { ...opts, headers, redirect: "manual" });
      if (url.startsWith(APP)) this.take(res);
      return res;
    }
    async signIn(userKey, org) {
      await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/next?user=${userKey}${org ? "&org=" + org : ""}`);
      let res = await this.req("/auth/login?return_to=/operator/");
      for (let hop = 0; hop < 5 && res.status >= 300 && res.status < 400; hop++) res = await this.req(res.headers.get("location"));
      return res;
    }
    json(path, opts) { return this.req(path, opts).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null), res: r })); }
  }
  const post = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  section("Not signed in");
  const anon = new Browser();
  for (const p of ["/operator/", "/operator/dashboard", "/operator/new-shipment", "/operator/device-setup", `/operator/shipment/${PDA.arc}`]) {
    const r = await anon.req(p);
    ok(r.status === 302 && r.headers.get("location").startsWith("/auth/login?return_to="), `page ${p} → sign-in`, `${r.status} ${r.headers.get("location")}`);
  }
  for (const [p, o] of [["/api/shipments/list"], [`/api/shipments/get?id=${PDA.arc}`], [`/api/shipments/canonical?id=${PDA.arc}`],
    [`/api/readings?shipment_id=${PDA.arc}`], ["/api/shipments"], [`/api/shipments/${PDA.arc}/events`], [`/api/shipments/${PDA.arc}/assignments`],
    ["/api/me"], ["/api/shipments/create", post({})], [`/api/shipments/${PDA.arc}/events`, post({ event: "wifi_updated", device_id: "x" })]]) {
    const r = await anon.req(p, o);
    ok(r.status === 401, `API ${o ? "POST " : ""}${p} → 401`, String(r.status));
  }

  section("Public routes still open");
  const ing = await fetch(APP + "/api/ingest", { method: "POST", headers: { "Content-Type": "application/json", "X-Ingest-Key": INGEST_KEY },
    body: JSON.stringify({ v: 1, shipment_id: PDA.arc, device_id: "arc-1", temp_c_centi: -1790 }) });
  ok(ing.status === 200, "ingest with INGEST_KEY, no session → 200", String(ing.status));
  const mon = await (await fetch(`${APP}/api/monitoring?shipment_id=${PDA.ss}`)).json();
  ok(mon.ok && mon.first_received_at && !("readings" in mon) && !("temp_c" in mon), "public /api/monitoring returns times only");
  ok((await fetch(APP + "/verify")).status === 200, "public verify page opens");
  ok((await fetch(`${APP}/verify/${PDA.ss}`)).status === 200, "public verify/<id> page opens");
  ok((await fetch(APP + "/api/devices/identity?serial=abcd")).status === 404, "device identity lookup stays public (404 unknown, not 401)");

  section("ARC admin");
  const arc = new Browser();
  let r = await arc.signIn("arcAdmin");
  ok(r.status === 200 && arc.jar.has("ag_session"), "signs in, lands on /operator/ with a session cookie", String(r.status));
  let j = await arc.json("/api/shipments/list");
  ok(j.status === 200 && j.body.shipments.map((s) => s.shipment_id).join() === PDA.arc, "sees only ARC deployments", JSON.stringify(j.body && j.body.shipments));
  ok((await arc.json(`/api/shipments/get?id=${PDA.ss}`)).status === 404, "Space Shack deployment by ID → 404");
  ok((await arc.json(`/api/shipments/canonical?id=${PDA.ss}`)).status === 404, "Space Shack config → 404");
  ok((await arc.json(`/api/readings?shipment_id=${PDA.ss}`)).status === 404, "Space Shack readings → 404");
  ok((await arc.json(`/api/shipments/${PDA.ss}/events`)).status === 404, "Space Shack change log → 404");
  ok((await arc.json(`/api/shipments/get?id=${PDA.legacy1}`)).status === 404, "Demo deployment by ID → 404");
  j = await arc.json(`/api/readings?shipment_id=${PDA.arc}`);
  ok(j.status === 200 && j.body.count === 2, "reads its own readings", JSON.stringify(j.body));
  j = await arc.json(`/api/shipments/${PDA.arc}/events`, post({ event: "wifi_updated", device_id: "arc-1", network_count: 1 }));
  ok(j.status === 200, "admin records a device-setup event", JSON.stringify(j.body));
  j = await arc.json(`/api/shipments/${PDA.arc}/events`);
  ok(j.body.events[0].actor === USERS.arcAdmin.email, "change-log actor is the signed-in user", JSON.stringify(j.body.events[0]));
  r = await arc.req("/operator/new-shipment");
  ok(r.status === 200, "admin can open the new-deployment page");
  ok(/no-store/.test(r.headers.get("cache-control") || ""), "signed-in portal pages are no-store (back button can't show them after sign-out)", r.headers.get("cache-control"));
  j = await arc.json("/api/me");
  ok(j.body.organization.name === "ARC" && j.body.role === "admin" && !j.body.demo && !("refreshToken" in j.body) && !JSON.stringify(j.body).includes("rt_"),
    "/api/me: org, role, no tokens", JSON.stringify(j.body));

  section("Viewer (ARC)");
  const viewer = new Browser();
  await viewer.signIn("arcViewer");
  ok((await viewer.json("/api/shipments/list")).body.shipments.length === 1, "reads ARC deployments");
  j = await viewer.json("/api/shipments/create", post({ name: "x" }));
  ok(j.status === 403, "crafted create request → 403", `${j.status} ${JSON.stringify(j.body)}`);
  j = await viewer.json(`/api/shipments/${PDA.arc}/events`, post({ event: "wifi_updated", device_id: "arc-1" }));
  ok(j.status === 403, "crafted device-setup event → 403", String(j.status));
  ok((await viewer.req("/operator/new-shipment")).status === 403, "new-deployment page → 403");
  ok((await viewer.req(`/operator/device-setup?id=${PDA.arc}`)).status === 403, "device-setup page → 403");

  section("Demo (shared read-only login)");
  const demo = new Browser();
  await demo.signIn("demo");
  j = await demo.json("/api/shipments/list");
  ok(j.body.shipments.map((s) => s.shipment_id).sort().join() === [PDA.legacy1, PDA.legacy2].sort().join(), "sees only the migrated old shipments");
  ok((await demo.json("/api/me")).body.demo === true, "/api/me marks the demo (banner)");
  j = await demo.json("/api/shipments/create", post({ name: "x" }));
  ok(j.status === 403 && /read-only/.test(j.body.error), "create refused: read-only", JSON.stringify(j.body));
  ok((await demo.json(`/api/shipments/${PDA.legacy1}/events`, post({ event: "wifi_updated", device_id: "d" }))).status === 403, "device events refused");

  section("April Gate staff");
  const staff = new Browser();
  await staff.signIn("staff", ORG.demo);
  j = await staff.json("/api/me");
  ok(j.body.organizations.length === 3, "switcher lists Demo, ARC and Space Shack", JSON.stringify(j.body.organizations));
  for (const [org, want] of [[ORG.arc, PDA.arc], [ORG.ss, PDA.ss], [ORG.demo, null]]) {
    j = await staff.json("/auth/switch", post({ organization_id: org }));
    ok(j.status === 200, `switches to ${org === ORG.arc ? "ARC" : org === ORG.ss ? "Space Shack" : "Demo"}`, JSON.stringify(j.body));
    const list = (await staff.json("/api/shipments/list")).body.shipments.map((s) => s.shipment_id);
    ok(want ? list.join() === want : list.length === 2, "  …and sees only that organization's data", list.join());
    await staff.req("/operator/");
  }
  j = await staff.json("/api/me");
  ok(j.body.demo && j.body.can.writeDeployments && j.body.can.deviceSetup, "staff in Demo can create demo deployments and set up demo devices", JSON.stringify(j.body.can));
  ok((await staff.req("/operator/new-shipment")).status === 200, "staff opens the new-deployment page in Demo");
  j = await staff.json(`/api/shipments/${PDA.legacy1}/events`, post({ event: "wifi_updated", device_id: "dev-1" }));
  ok(j.status === 400 && /monitor/i.test(j.body.error), "staff's device-setup write in Demo passes the permission check (refused only because it's not a monitor)", JSON.stringify(j.body));
  await staff.json("/auth/switch", post({ organization_id: ORG.arc }));
  j = await staff.json("/api/me");
  ok(j.body.staff_view === true && j.body.can.deviceSetup === true && j.body.can.writeDeployments === false, "staff in a pilot: staff bar, device setup yes, create no", JSON.stringify(j.body.can));
  ok((await staff.json("/api/shipments/create", post({ name: "x" }))).status === 403, "staff can't create deployments");
  ok((await staff.json("/auth/switch", post({ organization_id: ORG.stranger }))).status === 404, "can't switch to an unregistered organization");
  const staffAudit = sql(`SELECT action, COUNT(*) n FROM audit_log WHERE user_id = '${USERS.staff.id}' GROUP BY action`);
  const by = Object.fromEntries(staffAudit.map((x) => [x.action, x.n]));
  ok(by.switch_org >= 4 && by.view >= 3 && by.sign_in === 1, "staff switches and page views are in audit_log", JSON.stringify(by));
  const viewsBefore = sql(`SELECT COUNT(*) n FROM audit_log WHERE user_id = '${USERS.staff.id}' AND action = 'view'`)[0].n;
  const hops = [];
  let hop = await staff.req("/operator/dashboard.html");
  hops.push(hop.status + " " + (hop.headers.get("location") || ""));
  while (hop.status >= 300 && hop.status < 400) { hop = await staff.req(hop.headers.get("location")); hops.push(hop.status + " " + (hop.headers.get("location") || "")); }
  const added = sql(`SELECT COUNT(*) n FROM audit_log WHERE user_id = '${USERS.staff.id}' AND action = 'view'`)[0].n - viewsBefore;
  ok(added === 1 && hops.length === 2, "one page shown → one audit entry (the .html redirect hop isn't logged)", `${added} | ${hops.join(" → ")}`);
  ok(sql(`SELECT COUNT(*) n FROM audit_log WHERE details LIKE '%rt_%' OR details LIKE '%eyJ%'`)[0].n === 0, "audit_log holds no tokens");

  section("Session lifecycle");
  const exp = new Browser();
  await exp.signIn("ssAdmin");   // registers the user's email
  const t = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/tokens?user=ssAdmin&org=${ORG.ss}&expired=1`)).json();
  exp.jar.set("ag_session", await seal({ at: t.access_token, rt: t.refresh_token, org: ORG.ss }, COOKIE_PASSWORD, "session"));
  const before = exp.jar.get("ag_session");
  j = await exp.json("/api/shipments/list");
  ok(j.status === 200 && exp.jar.get("ag_session") !== before, "expired access token is refreshed transparently (new cookie)", String(j.status));
  const stolen = arc.jar.get("ag_session");
  r = await arc.req("/auth/logout");
  ok(r.status === 302 && !arc.jar.has("ag_session") && r.headers.get("location").includes("/user_management/sessions/logout"), "sign out clears the cookie and ends the WorkOS session");
  r = await arc.req("/operator/");
  ok(r.status === 302 && r.headers.get("location").startsWith("/auth/login"), "after sign-out, portal pages redirect to sign-in");
  r = await fetch(APP + "/api/shipments/list", { headers: { Cookie: "ag_session=" + stolen } });
  ok(r.status === 401, "a copied cookie stops working at sign-out", String(r.status));


  const arcAdminShot = new Browser();
  await arcAdminShot.signIn("arcAdmin");

  section("Sign-in edge cases");
  const no = new Browser();
  r = await no.signIn("noOrg");
  ok(r.status === 403 && !no.jar.has("ag_session"), "user in no organization → refused, no session", String(r.status));
  const html = await r.text();
  ok(/href="[^"]*\/user_management\/sessions\/logout\?session_id=/.test(html), "refusal page's Sign out ends the WorkOS session");
  const mem = new Browser();
  r = await mem.signIn("member");
  ok(r.status === 403 && /role &quot;member&quot;|role "member"/.test(await r.text()), "WorkOS default role 'member' → refused, page names the role");
  const ov = new Browser();
  r = await ov.signIn("orgViewer");
  ok(r.status === 200 && ov.jar.has("ag_session"), "organization-level role org-viewer works as viewer", String(r.status));
  const st = new Browser();
  r = await st.signIn("stranger");
  ok(r.status === 403 && !st.jar.has("ag_session"), "organization not registered in April Gate → refused", String(r.status));
  const csrf = new Browser();
  await csrf.req("/auth/login");
  r = await csrf.req("/auth/callback?code=whatever&state=forged");
  ok(r.status === 302 && r.headers.get("location").startsWith("/auth/login") && !csrf.jar.has("ag_session"),
    "callback without a valid state never uses the code; restarts sign-in once", `${r.status} ${r.headers.get("location")}`);
  r = await csrf.req("/auth/callback?code=whatever&state=forged");
  ok(r.status === 400 && !csrf.jar.has("ag_session"), "…and a second bad callback → 400, no loop");
  // A sign-in that began on WorkOS's side (password-reset email): no state cookie at all.
  const fromEmail = new Browser();
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/next?user=arcAdmin`);
  r = await fromEmail.req("/auth/callback?code=code_from_workos_page&state=");
  for (let hop = 0; hop < 6 && r.status >= 300 && r.status < 400; hop++) r = await fromEmail.req(r.headers.get("location"));
  ok(r.status === 200 && fromEmail.jar.has("ag_session"), "sign-in started from a WorkOS email lands in the portal", String(r.status));
  const redir = new Browser();
  await fetch(`http://127.0.0.1:${MOCK_PORT}/mock/next?user=arcAdmin`);
  r = await redir.req("/auth/login?return_to=//evil.example/");
  while (r.status >= 300 && r.status < 400 && !r.headers.get("location").startsWith("/operator") && !r.headers.get("location").includes("evil")) r = await redir.req(r.headers.get("location"));
  ok(r.headers.get("location") === "/operator/", "return_to to another site is ignored", r.headers.get("location"));

  if (process.env.E2E_SCREENSHOTS) {
    // Optional: E2E_SCREENSHOTS=<dir> saves the portal as each role sees it (local Chrome).
    section("Screenshots → " + process.env.E2E_SCREENSHOTS);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({ channel: "chrome", headless: true });
    const shots = [["arc-admin", arcAdminShot], ["viewer", viewer], ["demo", demo], ["staff-arc", staff]];
    for (const [name, b] of shots) {
      if (!b || !b.jar.get("ag_session")) continue;
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      await ctx.addCookies([{ name: "ag_session", value: b.jar.get("ag_session"), domain: "127.0.0.1", path: "/", httpOnly: true, secure: true, sameSite: "Lax" }]);
      const pg = await ctx.newPage();
      await pg.goto(APP + "/operator/", { waitUntil: "networkidle" });
      await pg.waitForTimeout(400);
      await pg.screenshot({ path: join(process.env.E2E_SCREENSHOTS, `portal-${name}.png`) });
      console.log("  saved portal-" + name + ".png");
      await ctx.close();
    }
    await browser.close();
  }

  section("Client code");
  let pub = "";
  try { pub = execFileSync("grep", ["-rlE", "sk_(test|live)_|WORKOS_API_KEY|WORKOS_COOKIE_PASSWORD", join(ROOT, "public")], { encoding: "utf8" }).trim(); }
  catch (e) { if (e.status !== 1) throw e; }   // grep exits 1 when nothing matches
  ok(pub === "", "no WorkOS secrets referenced under public/", pub);
} catch (err) {
  fail++;
  console.error("\n✗ harness error:", err && (err.stderr || err.message || err), err && err.cause ? "\n  cause: " + (err.cause.message || err.cause) : "", "\n  at:", err && err.stack && err.stack.split("\n").slice(1, 4).join(" | "));
  if (logs) console.error("\n--- wrangler log tail ---\n" + logs.split("\n").slice(-25).join("\n"));
} finally {
  if (pages) pages.kill("SIGTERM");
  if (mock) await mock.close();
  await new Promise((r) => setTimeout(r, 500));
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
