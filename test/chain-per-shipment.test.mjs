/**
 * Solana network per shipment (Claude_Code_Instructions_Web_Network_Per_Shipment_2026-12-18).
 *
 * Each shipment lives on the network named in shipments.blockchain_url
 * ('devnet' | 'mainnet'), mapped in code by chainFor() to the RPC secret,
 * fee payer, programs and Explorer links. Routes reach a chain only through it.
 *
 * Run:  npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair } from "@solana/web3.js";
import {
  chainFor, chainForNetwork, chainForShipmentId, publicChainOf, ChainConfigError,
  NETWORKS, UNKNOWN_SHIPMENT_NETWORK, LEGACY_PROGRAM_ID, CURRENT_PROGRAM_ID,
} from "../public/shared/solana-programs.js";
import { canonicalConfigString, configCommitment } from "../public/shared/shipment-config.js";
import { onRequestGet as locate } from "../functions/api/chain/locate.js";
import { onRequestGet as history } from "../functions/api/chain/history.js";
import { onRequestPost as create, decideNetwork } from "../functions/api/shipments/create.js";
import { onRequestGet as assignments } from "../functions/api/shipments/[shipmentId]/assignments.js";
import { onRequestGet as list } from "../functions/api/shipments/list.js";
import { onRequestGet as get } from "../functions/api/shipments/get.js";
import { onRequestPost as registerDevice, registrationMessage } from "../functions/api/devices/identity.js";

const DEV = "4JXLrE9xuAm8JqUxH8fG2yK7hNi7rB7GhDY3xVqKz1Q2";
const MAIN = "9wHqUj3aT2ybq9bxw8dXHgbdjVUemWx3NrPkfDJeQ6Co";
const UNKNOWN = "11111111111111111111111111111111";
const ENV = { DEVNET_URL: "https://devnet.rpc.example/?k=d", MAINNET_URL: "https://mainnet.rpc.example/?k=m" };
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");

// ── fakes ───────────────────────────────────────────────────────────────────
/** A D1 stand-in: shipments by id, organizations by id, records inserts and audit rows. */
function fakeDb({ shipments = {}, orgs = {} } = {}) {
  const inserted = [], audits = [];
  const db = {
    inserted, audits,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() {
          if (/FROM shipments WHERE shipment_id = \?( AND org_id = \?)?/.test(sql)) {
            const r = shipments[args[0]];
            if (!r || (args.length > 1 && r.org_id !== args[1])) return null;
            return r;
          }
          if (/SELECT default_network FROM organizations WHERE id = \?/.test(sql)) return orgs[args[0]] || null;
          throw new Error("unexpected first(): " + sql);
        },
        async run() {
          if (/^\s*INSERT INTO shipments/.test(sql)) { inserted.push(args); return {}; }
          if (/INSERT INTO audit_log/.test(sql)) { audits.push({ action: args[4], target: args[5], details: JSON.parse(args[6] || "null"), role: args[3], email: args[1], org: args[2] }); return {}; }
          if (/INSERT INTO deployment_private/.test(sql)) return {};
          throw new Error("unexpected run(): " + sql);
        },
        async all() {
          if (/FROM shipments WHERE org_id = \?/.test(sql)) {
            return { results: Object.values(shipments).filter((r) => r.org_id === args[0]) };
          }
          throw new Error("unexpected all(): " + sql);
        },
      };
      return stmt;
    },
  };
  return db;
}

/** Replace global fetch for one test: records calls, answers JSON-RPC by method. */
function mockRpc(handler) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), method: body.method, params: body.params });
    const result = await handler(String(url), body.method, body.params);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  };
  return { calls, restore: () => { globalThis.fetch = orig; } };
}

const ROWS = {
  [DEV]: { shipment_id: DEV, blockchain_url: "devnet", org_id: 1, type: "shipment" },
  [MAIN]: { shipment_id: MAIN, blockchain_url: "mainnet", org_id: 1, type: "shipment" },
};

// ── the mapping ─────────────────────────────────────────────────────────────
test("only two networks, each with its own RPC secret, fee payer and Explorer links", () => {
  assert.deepEqual([...NETWORKS], ["devnet", "mainnet"]);
  const d = chainForNetwork("devnet", ENV), m = chainForNetwork("mainnet", ENV);
  assert.equal(d.rpcUrl(), ENV.DEVNET_URL);
  assert.equal(m.rpcUrl(), ENV.MAINNET_URL);
  assert.equal(d.keypairVar, "APRILGATE_DEVNET_KEYPAIR");
  assert.equal(m.keypairVar, "APRILGATE_MAINNET_KEYPAIR");
  assert.equal(m.programId, CURRENT_PROGRAM_ID);        // same program ID on both
  assert.equal(d.programId, CURRENT_PROGRAM_ID);
  assert.deepEqual([...d.programIds], [LEGACY_PROGRAM_ID, CURRENT_PROGRAM_ID]);
  assert.deepEqual([...m.programIds], [CURRENT_PROGRAM_ID]);
  assert.equal(m.explorerAddress(MAIN), `https://explorer.solana.com/address/${MAIN}`);
  assert.equal(m.explorerTx("sig"), "https://explorer.solana.com/tx/sig");
  assert.equal(d.explorerAddress(DEV), `https://explorer.solana.com/address/${DEV}?cluster=devnet`);
  assert.equal(d.solscanTx("sig"), "https://solscan.io/tx/sig?cluster=devnet");
});

test("an unknown network is an error, never a silent default", () => {
  for (const v of [undefined, null, "", "testnet", "https://api.devnet.solana.com", "DEVNET", "DEVNET_URL"]) {
    assert.throws(() => chainFor({ blockchain_url: v }, ENV), ChainConfigError, String(v));
  }
  assert.throws(() => chainFor(null, ENV), ChainConfigError);
  assert.equal(publicChainOf({ blockchain_url: "testnet" }), null);
});

test("a missing secret fails only that network, with a clear message", () => {
  const env = { DEVNET_URL: ENV.DEVNET_URL };
  assert.equal(chainForNetwork("devnet", env).rpcUrl(), ENV.DEVNET_URL);
  assert.throws(() => chainForNetwork("mainnet", env).rpcUrl(), /Solana mainnet is not configured on this server \(MAINNET_URL is not set\)/);
  assert.equal(chainForNetwork("mainnet", env).configured(), false);
  assert.throws(() => chainForNetwork("devnet", {}).keypairJson(), /APRILGATE_DEVNET_KEYPAIR/);
  // Mainnet's wallet is never used for devnet, even when only mainnet's is set.
  assert.throws(() => chainForNetwork("devnet", { APRILGATE_MAINNET_KEYPAIR: "[1]" }).keypairJson(), ChainConfigError);
});

test("the browser view holds no secret; the devnet badge flag is devnet only", () => {
  const d = chainFor(ROWS[DEV], ENV).public, m = chainFor(ROWS[MAIN], ENV).public;
  assert.deepEqual(Object.keys(d).sort(), ["explorer_suffix", "label", "network", "program_ids", "rpc", "test"]);
  assert.ok(!JSON.stringify([d, m]).includes("rpc.example"));
  assert.equal(d.test, true);
  assert.equal(m.test, false);
  assert.equal(d.rpc, "https://api.devnet.solana.com");
  assert.equal(m.rpc, "https://api.mainnet-beta.solana.com");
});

test("a shipment's network comes from its own row; an unknown address is mainnet", async () => {
  const db = fakeDb({ shipments: ROWS });
  assert.equal((await chainForShipmentId(db, DEV, ENV)).chain.network, "devnet");
  assert.equal((await chainForShipmentId(db, MAIN, ENV)).chain.network, "mainnet");
  const u = await chainForShipmentId(db, UNKNOWN, ENV);
  assert.equal(u.known, false);
  assert.equal(u.chain.network, UNKNOWN_SHIPMENT_NETWORK);
  assert.equal(UNKNOWN_SHIPMENT_NETWORK, "mainnet");
});

// ── no route builds a connection any other way ──────────────────────────────
function filesUnder(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}
test("no route reads the old RPC secrets or hard-codes a Solana RPC", () => {
  const files = [...filesUnder("functions"), ...filesUnder("server")].filter((f) => f.endsWith(".js"));
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.ok(!/SOLANA_RPC_URL|SOLANA_MAINNET_RPC_URL|CREATE_BLOCKCHAIN_URL/.test(src), f + " reads an old chain variable");
    assert.ok(!/api\.(devnet|mainnet-beta)\.solana\.com/.test(src), f + " hard-codes a Solana RPC");
    assert.ok(!/explorer\.solana\.com|solscan\.io/.test(src), f + " builds an Explorer link itself");
  }
  for (const f of ["public/operator/shipment.html", "public/operator/dashboard.html", "public/operator/device-setup.js", "public/verify.html"]) {
    assert.ok(!/api\.(devnet|mainnet-beta)\.solana\.com/.test(readFileSync(f, "utf8")), f + " hard-codes a Solana RPC");
  }
});

// ── /api/chain/locate (verify page) ─────────────────────────────────────────
test("/api/chain/locate: the shipment's network; unknown → mainnet; never a secret", async () => {
  const env = { ...ENV, WAITLIST_DB: fakeDb({ shipments: ROWS }) };
  const call = async (a) => (await locate({ request: new Request("https://x/api/chain/locate?address=" + a), env })).json();
  const d = await call(DEV);
  assert.equal(d.known, true);
  assert.equal(d.chain.network, "devnet");
  assert.equal(d.chain.label, "Solana devnet");
  assert.equal(d.chain.explorer_suffix, "?cluster=devnet");
  assert.equal(d.chain.test, true);
  assert.equal((await call(MAIN)).chain.network, "mainnet");
  const u = await call(UNKNOWN);
  assert.equal(u.known, false);
  assert.equal(u.chain.network, "mainnet");
  assert.equal(u.chain.test, false);
  assert.ok(!JSON.stringify([d, u]).includes("rpc.example"));
  assert.equal((await call("not-an-address")).ok, false);
});

// ── /api/chain/history ──────────────────────────────────────────────────────
test("/api/chain/history reads each shipment on its own network's secret", async () => {
  const m = mockRpc((url, method) => method === "getAccountInfo"
    ? { value: { owner: url.includes("devnet") ? LEGACY_PROGRAM_ID : CURRENT_PROGRAM_ID } }
    : { data: [], paginationToken: null });
  try {
    const env = { ...ENV, WAITLIST_DB: fakeDb({ shipments: ROWS }) };
    const r1 = await history({ request: new Request("https://x/?address=" + DEV), env });
    assert.equal(r1.status, 200);
    assert.ok(m.calls.every((c) => c.url === ENV.DEVNET_URL));
    m.calls.length = 0;
    const r2 = await history({ request: new Request("https://x/?address=" + MAIN), env });
    assert.equal(r2.status, 200);
    assert.ok(m.calls.length && m.calls.every((c) => c.url === ENV.MAINNET_URL));
  } finally { m.restore(); }
});

test("with MAINNET_URL unset, devnet history works and mainnet says it isn't configured", async () => {
  const m = mockRpc((url, method) => method === "getAccountInfo" ? { value: { owner: CURRENT_PROGRAM_ID } } : { data: [] });
  try {
    const env = { DEVNET_URL: ENV.DEVNET_URL, WAITLIST_DB: fakeDb({ shipments: ROWS }) };
    assert.equal((await history({ request: new Request("https://x/?address=" + DEV), env })).status, 200);
    const r = await history({ request: new Request("https://x/?address=" + MAIN), env });
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /Solana mainnet is not configured/);
    // The legacy program was never on mainnet: its accounts aren't served there.
    const env2 = { ...ENV, WAITLIST_DB: fakeDb({ shipments: ROWS }) };
    m.restore();
    const m2 = mockRpc((url, method) => method === "getAccountInfo" ? { value: { owner: LEGACY_PROGRAM_ID } } : { data: [] });
    try { assert.equal((await history({ request: new Request("https://x/?address=" + MAIN), env: env2 })).status, 404); }
    finally { m2.restore(); }
  } finally { m.restore(); }
});

// ── shipment rows to the portal carry the browser-safe chain ────────────────
const AUTH = (o = {}) => ({ orgId: 1, userId: "user_1", email: "a@b.c", role: "operator", roles: ["operator"], can: { writeDeployments: true }, ...o });
test("/api/shipments/list and /get carry `chain`, so the devnet badge shows on devnet rows only", async () => {
  const env = { WAITLIST_DB: fakeDb({ shipments: ROWS }) };
  const l = await (await list({ env, data: { auth: AUTH() } })).json();
  const byId = Object.fromEntries(l.shipments.map((s) => [s.shipment_id, s]));
  assert.equal(byId[DEV].chain.test, true);
  assert.equal(byId[MAIN].chain.test, false);
  const g = await (await get({ request: new Request("https://x/?id=" + MAIN), env, data: { auth: AUTH() } })).json();
  assert.equal(g.shipment.chain.network, "mainnet");
  assert.equal(g.shipment.chain.explorer_suffix, "");
});

test("assignments: devnet works with MAINNET_URL unset; mainnet answers a configuration error", async () => {
  const m = mockRpc((url, method) => method === "getAccountInfo" ? { value: null } : []);
  try {
    const env = { DEVNET_URL: ENV.DEVNET_URL, WAITLIST_DB: fakeDb({ shipments: ROWS }) };
    const ok = await assignments({ params: { shipmentId: DEV }, env, data: { auth: AUTH() } });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).blockchain_url, "devnet");
    const bad = await assignments({ params: { shipmentId: MAIN }, env, data: { auth: AUTH() } });
    assert.equal(bad.status, 503);
    assert.match((await bad.json()).error, /MAINNET_URL/);
  } finally { m.restore(); }
});

// ── creating a shipment ─────────────────────────────────────────────────────
const SHIPMENT = {
  type: "shipment", name: "Test lot", tier: "Essential", temp_c_min: 2, temp_c_max: 8, num_devices: 2,
  reading_interval_min: 15, anchor_cadence: "hourly", estimated_duration: "2_4d", origin: "A", destination: "B",
};
const DEVNET_KP = Keypair.generate(), MAINNET_KP = Keypair.generate();
const KEYS = { APRILGATE_DEVNET_KEYPAIR: JSON.stringify([...DEVNET_KP.secretKey]), APRILGATE_MAINNET_KEYPAIR: JSON.stringify([...MAINNET_KP.secretKey]) };
const ORGS = { 1: { default_network: "mainnet" }, 2: { default_network: "devnet" } };   // 1 customer, 2 April Gate Test

async function createAs(auth, body, env = {}) {
  const db = fakeDb({ orgs: ORGS });
  const m = mockRpc((url, method) => method === "getLatestBlockhash"
    ? { value: { blockhash: "11111111111111111111111111111111" } }
    : "5sig" + (url.includes("devnet") ? "Dev" : "Main"));
  try {
    const res = await create({
      request: new Request("https://x/api/shipments/create", { method: "POST", body: JSON.stringify(body) }),
      env: { ...ENV, ...KEYS, WAITLIST_DB: db, ...env }, data: { auth },
    });
    return { res, json: await res.json(), db, calls: m.calls };
  } finally { m.restore(); }
}
const COL = { config_json: 14, program_id: 17, org_id: 18, network: 19, blockchain_url: 20, authority: 13, commitment: 11 };

test("customer operator → mainnet, on mainnet's RPC and wallet; config is v3.2-shaped and hashes to its commitment", async () => {
  const { res, json, db, calls } = await createAs(AUTH(), SHIPMENT);
  assert.equal(res.status, 200);
  assert.equal(json.ok, true, json.error);
  assert.equal(json.network, "mainnet");
  assert.equal(json.solscan_url, "https://solscan.io/tx/5sigMain");
  assert.ok(calls.length && calls.every((c) => c.url === ENV.MAINNET_URL));
  const row = db.inserted[0];
  assert.equal(row[COL.blockchain_url], "mainnet");
  assert.equal(row[COL.authority], MAINNET_KP.publicKey.toBase58());
  assert.equal(row[COL.program_id], CURRENT_PROGRAM_ID);
  const cfg = JSON.parse(row[COL.config_json]);
  assert.ok(!("network" in cfg) && !("blockchain_url" in cfg) && !("cluster" in cfg), "no network in the config");
  assert.equal(hex(await configCommitment(cfg)), row[COL.commitment]);
  assert.ok(!canonicalConfigString(cfg).includes("mainnet"));
  const a = db.audits.find((x) => x.action === "create_deployment");
  assert.equal(a.details.network, "mainnet");
  assert.equal(a.details.network_override, false);
  assert.ok(!db.audits.some((x) => x.action === "network_override"));
});

test("a non-staff request that names a network → 403, before anything touches the chain", async () => {
  for (const network of ["devnet", "mainnet", null, ""]) {
    const { res, json, db, calls } = await createAs(AUTH(), { ...SHIPMENT, network });
    assert.equal(res.status, 403, String(network));
    assert.equal(json.ok, false);
    assert.equal(calls.length, 0);
    assert.equal(db.inserted.length, 0);
  }
  const admin = await createAs(AUTH({ role: "admin", roles: ["admin"] }), { ...SHIPMENT, network: "devnet" });
  assert.equal(admin.res.status, 403);
});

const STAFF_TEST = AUTH({ orgId: 2, role: "staff", roles: ["staff"] });
test("staff in April Gate Test: no override → devnet; network: mainnet → mainnet; both audited", async () => {
  const d = await createAs(STAFF_TEST, SHIPMENT);
  assert.equal(d.json.ok, true, d.json.error);
  assert.equal(d.json.network, "devnet");
  assert.equal(d.db.inserted[0][COL.blockchain_url], "devnet");
  assert.equal(d.db.inserted[0][COL.authority], DEVNET_KP.publicKey.toBase58());
  assert.ok(d.calls.every((c) => c.url === ENV.DEVNET_URL));
  assert.equal(d.db.audits.find((x) => x.action === "create_deployment").details.network, "devnet");

  const m = await createAs(STAFF_TEST, { ...SHIPMENT, network: "mainnet" });
  assert.equal(m.json.ok, true, m.json.error);
  assert.equal(m.json.network, "mainnet");
  assert.equal(m.db.inserted[0][COL.blockchain_url], "mainnet");
  assert.equal(m.db.inserted[0][COL.authority], MAINNET_KP.publicKey.toBase58());
  assert.ok(m.calls.every((c) => c.url === ENV.MAINNET_URL));
  const o = m.db.audits.find((x) => x.action === "network_override");
  assert.ok(o, "override logged");
  assert.equal(o.target, m.json.shipment_id);
  assert.equal(o.details.network, "mainnet");
  assert.equal(o.org, 2);
  assert.equal(o.email, "a@b.c");
});

test("staff override must be devnet or mainnet", async () => {
  const { res } = await createAs(STAFF_TEST, { ...SHIPMENT, network: "testnet" });
  assert.equal(res.status, 400);
});

test("no default_network → refused, never guessed", async () => {
  const r = await decideNetwork(fakeDb({ orgs: { 1: { default_network: null } } }), AUTH(), {});
  assert.ok(r.error);
  const r2 = await decideNetwork(fakeDb({ orgs: {} }), AUTH(), {});
  assert.ok(r2.error);
});

test("a network without its secrets: create fails clearly, the other network still works", async () => {
  const { json, calls } = await createAs(AUTH(), SHIPMENT, { MAINNET_URL: undefined });
  assert.equal(json.ok, false);
  assert.match(json.error, /MAINNET_URL/);
  assert.equal(calls.length, 0);
  const d = await createAs(STAFF_TEST, SHIPMENT, { MAINNET_URL: undefined, APRILGATE_MAINNET_KEYPAIR: undefined });
  assert.equal(d.json.ok, true, d.json.error);
});

// ── the database enforces the column (schema/shipments_network.sql) ─────────
test("blockchain_url: only devnet/mainnet on insert, never changed afterwards", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE shipments (shipment_id TEXT PRIMARY KEY, name TEXT,
           blockchain_url TEXT NOT NULL DEFAULT 'https://api.devnet.solana.com')`);
  db.exec(readFileSync("schema/shipments_network.sql", "utf8"));
  db.exec(readFileSync("schema/shipments_network.sql", "utf8"));   // idempotent
  db.prepare("INSERT INTO shipments (shipment_id, name, blockchain_url) VALUES ('a', 'x', 'devnet')").run();
  db.prepare("INSERT INTO shipments (shipment_id, name, blockchain_url) VALUES ('b', 'x', 'mainnet')").run();
  assert.throws(() => db.prepare("INSERT INTO shipments (shipment_id, name) VALUES ('c', 'x')").run(), /devnet or mainnet/);
  assert.throws(() => db.prepare("INSERT INTO shipments (shipment_id, name, blockchain_url) VALUES ('d', 'x', 'testnet')").run(), /devnet or mainnet/);
  assert.throws(() => db.prepare("UPDATE shipments SET blockchain_url = 'mainnet' WHERE shipment_id = 'a'").run(), /fixed at creation/);
  db.prepare("UPDATE shipments SET blockchain_url = 'devnet', name = 'y' WHERE shipment_id = 'a'").run();   // unchanged value: fine
  assert.equal(db.prepare("SELECT name FROM shipments WHERE shipment_id = 'a'").get().name, "y");
});

// ── device registration reads the authority through chainFor ────────────────
test("/api/devices/identity: authority read via chainFor on each configured network", async () => {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const cfg = new Uint8Array(40);
  cfg.set([155, 12, 170, 224, 30, 250, 204, 130], 0);
  cfg.set(pub, 8);
  const ecdh = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const p256 = new Uint8Array(await crypto.subtle.exportKey("raw", ecdh.publicKey));
  const b64url = (u8) => Buffer.from(u8).toString("base64url");
  const body = { serial: "abcd1234", device_id: "AG-1234", identity_pub: b64url(p256), device_key: "ab".repeat(32), ts: new Date().toISOString().slice(0, 19) + "Z" };
  body.signature = hex(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, kp.privateKey, registrationMessage(body))));
  const store = { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => ({}) }) }) };
  // Only devnet holds the Config account (mainnet not initialised yet).
  const m = mockRpc((url) => url === ENV.DEVNET_URL
    ? { value: { owner: CURRENT_PROGRAM_ID, data: [Buffer.from(cfg).toString("base64"), "base64"] } }
    : { value: null });
  try {
    const r = await registerDevice({ request: new Request("https://x/", { method: "POST", body: JSON.stringify(body) }), env: { ...ENV, WAITLIST_DB: store } });
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
    assert.deepEqual([...new Set(m.calls.map((c) => c.url))], [ENV.MAINNET_URL, ENV.DEVNET_URL]);   // mainnet first
    m.calls.length = 0;
    const none = await registerDevice({ request: new Request("https://x/", { method: "POST", body: JSON.stringify(body) }), env: { WAITLIST_DB: store } });
    assert.equal(none.status, 503);
    assert.equal(m.calls.length, 0);
  } finally { m.restore(); }
});
