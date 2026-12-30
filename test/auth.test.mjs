// Operator sign-in (WorkOS) — unit tests for the security-critical helpers.
// The full flow is covered by scripts/auth-e2e/run.mjs (npm run test:auth-e2e).
import { test } from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { seal, unseal, cookie, readCookie } from "../server/auth/seal.js";
import { verifyAccessToken, _clearJwksCache } from "../server/auth/workos.js";
import { permissions, rolesFrom } from "../server/auth/session.js";
import { safeReturnTo } from "../server/auth/http.js";
import { orgOf, listShipments, OrgScopeError } from "../server/org-data.js";
import { PUBLIC_API } from "../functions/api/_middleware.js";

const PW = "unit-test-cookie-password-0123456789abc";

test("sealed cookies round-trip; tampering, another password or purpose → null", async () => {
  const v = await seal({ at: "a", rt: "r", org: "org_x" }, PW, "session");
  assert.deepEqual(await unseal(v, PW, "session"), { at: "a", rt: "r", org: "org_x" });
  const flip = v.slice(0, -2) + (v.at(-2) === "A" ? "B" : "A") + v.at(-1);
  assert.equal(await unseal(flip, PW, "session"), null);
  assert.equal(await unseal(v, PW + "x", "session"), null);
  assert.equal(await unseal(v, PW, "auth-state"), null);
  assert.equal(await unseal("garbage", PW, "session"), null);
  await assert.rejects(seal({}, "short", "session"));
  assert.match(cookie("ag_session", "x"), /HttpOnly; Secure; SameSite=Lax/);
  assert.equal(readCookie(new Request("https://x", { headers: { Cookie: "a=1; ag_session=v1.zz; b=2" } }), "ag_session"), "v1.zz");
});

test("access tokens: valid RS256 accepted; forged, expired, wrong alg rejected", async () => {
  const kp = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const other = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await webcrypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1" };
  const b64 = (x) => Buffer.from(typeof x === "string" ? x : JSON.stringify(x)).toString("base64url");
  const make = async (claims, { key = kp.privateKey, alg = "RS256", kid = "k1" } = {}) => {
    const h = b64({ alg, kid }), b = b64(claims);
    const sig = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(h + "." + b));
    return `${h}.${b}.${Buffer.from(sig).toString("base64url")}`;
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  _clearJwksCache();
  try {
    const env = { WORKOS_CLIENT_ID: "client_unit", WORKOS_API_BASE: "https://mock" };
    const now = Math.floor(Date.now() / 1000);
    const good = { sub: "user_1", sid: "session_1", org_id: "org_1", role: "viewer", exp: now + 300 };
    assert.equal((await verifyAccessToken(env, await make(good))).ok, true);
    assert.equal((await verifyAccessToken(env, await make(good, { key: other.privateKey }))).reason, "signature");
    const expired = await verifyAccessToken(env, await make({ ...good, exp: now - 120 }));
    assert.equal(expired.ok, false); assert.equal(expired.expired, true);
    assert.equal((await verifyAccessToken(env, await make(good, { alg: "none" }))).reason, "alg");
    assert.equal((await verifyAccessToken(env, await make(good, { kid: "nope" }))).reason, "unknown key");
    assert.equal((await verifyAccessToken(env, "a.b")).reason, "malformed");
  } finally { globalThis.fetch = realFetch; _clearJwksCache(); }
});

test("role rules: viewer reads; operator/admin write; staff: test deployments and device setup everywhere; demo login never writes", () => {
  const P = (roles, status) => permissions(roles, status);
  assert.deepEqual(P(["viewer"], "pilot"), { read: true, writeDeployments: false, deviceSetup: false, admin: false, location: false });
  assert.deepEqual(P(["operator"], "pilot"), { read: true, writeDeployments: true, deviceSetup: true, admin: false, location: true });
  assert.deepEqual(P(["admin"], "customer"), { read: true, writeDeployments: true, deviceSetup: true, admin: true, location: true });
  assert.deepEqual(P(["staff"], "pilot"), { read: true, writeDeployments: true, deviceSetup: true, admin: false, location: true });
  assert.deepEqual(P(["staff"], "customer"), { read: true, writeDeployments: true, deviceSetup: true, admin: false, location: true });
  for (const r of ["admin", "operator", "viewer"]) {
    const p = P([r], "demo");
    assert.equal(p.writeDeployments || p.deviceSetup || p.admin, false, r + " in demo");
  }
  assert.deepEqual(P(["staff"], "demo"), { read: true, writeDeployments: true, deviceSetup: true, admin: false, location: true });
  assert.equal(P([], "pilot").read, false);
  assert.deepEqual(rolesFrom({ role: "admin", roles: ["admin", "bogus"] }), ["admin"]);
  assert.deepEqual(rolesFrom({ role: "org-viewer" }), ["viewer"]);
  assert.deepEqual(rolesFrom({ role: "member" }), []);
  assert.deepEqual(rolesFrom({ role: "org-member" }), []);
});

test("return_to only accepts same-site paths", () => {
  for (const ok of ["/operator/", "/operator/shipment/abc?x=1"]) assert.equal(safeReturnTo(ok), ok);
  for (const bad of ["//evil.com", "https://evil.com", "/\\evil.com", "evil", "/auth/login", "/x\n", null, 5]) assert.equal(safeReturnTo(bad), "/operator/");
});

test("data access refuses to run without an organization", async () => {
  let queried = false;
  const db = { prepare: () => { queried = true; return { bind: () => ({ all: async () => ({ results: [] }) }) }; } };
  for (const auth of [null, {}, { orgId: 0 }, { orgId: "1" }]) assert.throws(() => orgOf(auth), OrgScopeError);
  await assert.rejects(listShipments(db, null), OrgScopeError);
  assert.equal(queried, false);
});

test("the public API list is exactly what the device, the verify page and the station need", () => {
  assert.deepEqual([...PUBLIC_API].sort(), ["/api/chain/history", "/api/chain/locate", "/api/chain/rpc/devnet", "/api/chain/rpc/mainnet", "/api/devices/identity", "/api/ingest", "/api/monitoring"]);
});
