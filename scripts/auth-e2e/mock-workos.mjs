/**
 * A small stand-in for the WorkOS AuthKit API, for scripts/auth-e2e/run.mjs.
 * Implements exactly what server/auth/workos.js calls, with the same shapes:
 *   GET  /user_management/authorize                 → 302 redirect_uri?code&state (user picked via /mock/next)
 *   POST /user_management/authenticate              authorization_code | refresh_token (+ organization_id)
 *   GET  /user_management/organization_memberships  ?user_id
 *   GET  /user_management/sessions/logout           ?session_id&return_to → revokes, 302
 *   GET  /sso/jwks/<client_id>
 * Test controls: GET /mock/next?user=<key>[&org=<org id>], GET /mock/expire-next (next tokens already expired).
 * Access tokens are real RS256 JWTs signed by a key generated at start-up.
 */
import http from "node:http";
import { webcrypto as crypto } from "node:crypto";

export const CLIENT_ID = "client_e2e000000000000000000000";
export const API_KEY = "sk_test_e2e_not_a_real_key";
export const ORG = {
  demo: "org_01E2EDEMO00000000000000000",
  arc: "org_01E2EARC000000000000000000",
  ss: "org_01E2ESPACESHACK00000000000",
  stranger: "org_01E2ESTRANGER0000000000000",
};
const ORG_NAME = { [ORG.demo]: "April Gate Demo", [ORG.arc]: "ARC", [ORG.ss]: "Space Shack", [ORG.stranger]: "Unregistered Co" };
export const USERS = {
  arcAdmin: { id: "user_e2e_arc_admin", email: "arc-admin@example.test", m: [[ORG.arc, "admin"]] },
  arcViewer: { id: "user_e2e_arc_viewer", email: "arc-viewer@example.test", m: [[ORG.arc, "viewer"]] },
  ssAdmin: { id: "user_e2e_ss_admin", email: "ian@example.test", m: [[ORG.ss, "admin"]] },
  demo: { id: "user_e2e_demo", email: "demo@example.test", m: [[ORG.demo, "viewer"]] },
  staff: { id: "user_e2e_staff", email: "staff@example.test", m: [[ORG.demo, "staff"], [ORG.arc, "staff"], [ORG.ss, "staff"]] },
  noOrg: { id: "user_e2e_noorg", email: "noorg@example.test", m: [] },
  member: { id: "user_e2e_member", email: "member@example.test", m: [[ORG.demo, "member"]] },
  orgViewer: { id: "user_e2e_orgviewer", email: "orgviewer@example.test", m: [[ORG.demo, "org-viewer"]] },
  stranger: { id: "user_e2e_stranger", email: "x@stranger.test", m: [[ORG.stranger, "admin"]] },
};

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const rand = (n = 12) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function startMock(port) {
  const kp = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "e2e-key-1", use: "sig", alg: "RS256" };

  let next = { user: null, org: null };
  let expireNext = false;
  const codes = new Map();     // code -> { user, org, sid }
  const refresh = new Map();   // rt -> { user, org, sid }
  const revoked = new Set();   // sid
  const log = [];

  async function tokens(userKey, org, sid) {
    const u = USERS[userKey];
    const role = (u.m.find(([o]) => o === org) || [])[1];
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://mock.workos", sub: u.id, sid, org_id: org, role, roles: role ? [role] : [], iat: now, exp: expireNext ? now - 120 : now + 300 };
    expireNext = false;
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: jwk.kid }));
    const body = b64url(JSON.stringify(claims));
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(head + "." + body));
    const rt = "rt_" + rand();
    refresh.set(rt, { user: userKey, org, sid });
    return {
      user: { object: "user", id: u.id, email: u.email, first_name: "E2E", last_name: userKey },
      organization_id: org, access_token: `${head}.${body}.${b64url(sig)}`, refresh_token: rt, authentication_method: "Password",
    };
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(body == null ? "" : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((ok) => { let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => { try { ok(JSON.parse(d || "{}")); } catch { ok({}); } }); });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = url.pathname;
    log.push(`${req.method} ${p}`);
    try {
      if (p === "/mock/next") { next = { user: url.searchParams.get("user"), org: url.searchParams.get("org") }; return send(res, 200, { ok: true }); }
      if (p === "/mock/expire-next") { expireNext = true; return send(res, 200, { ok: true }); }
      if (p === "/mock/tokens") {   // tokens for a test-made cookie; expired=1 → access token already expired
        const userKey = url.searchParams.get("user"), org = url.searchParams.get("org");
        if (url.searchParams.get("expired") === "1") expireNext = true;
        return send(res, 200, await tokens(userKey, org, "session_" + rand(8).replace(/[^A-Za-z0-9]/g, "x")));
      }
      if (p === "/mock/log") return send(res, 200, log);

      if (p === "/user_management/authorize") {
        const q = url.searchParams;
        if (q.get("client_id") !== CLIENT_ID || q.get("response_type") !== "code" || q.get("provider") !== "authkit" || !q.get("state") || !q.get("redirect_uri")) {
          return send(res, 400, { error: "invalid_request" });
        }
        const u = USERS[next.user];
        if (!u) return send(res, 400, { error: "no mock user selected" });
        const org = next.org || (u.m[0] && u.m[0][0]) || null;
        const code = "code_" + rand();
        codes.set(code, { user: next.user, org, sid: "session_" + rand(8).replace(/[^A-Za-z0-9]/g, "x") });
        const to = new URL(q.get("redirect_uri"));
        to.searchParams.set("code", code); to.searchParams.set("state", q.get("state"));
        res.writeHead(302, { Location: to.toString() }); return res.end();
      }
      if (p === "/user_management/authenticate" && req.method === "POST") {
        const b = await readBody(req);
        if (b.client_id !== CLIENT_ID || b.client_secret !== API_KEY) return send(res, 401, { error: "invalid_client" });
        if (b.grant_type === "authorization_code") {
          const c = codes.get(b.code); codes.delete(b.code);
          if (!c) return send(res, 400, { error: "invalid_grant", error_description: "bad code" });
          const t = await tokens(c.user, c.org, c.sid);
          if (!c.org) delete t.organization_id;
          return send(res, 200, t);
        }
        if (b.grant_type === "refresh_token") {
          const r = refresh.get(b.refresh_token);
          if (!r || revoked.has(r.sid)) return send(res, 400, { error: "invalid_grant", error_description: "session ended" });
          refresh.delete(b.refresh_token);
          const org = b.organization_id || r.org;
          if (!USERS[r.user].m.some(([o]) => o === org)) return send(res, 400, { error: "invalid_grant", code: "organization_membership_not_found" });
          return send(res, 200, await tokens(r.user, org, r.sid));
        }
        return send(res, 400, { error: "unsupported_grant_type" });
      }
      if (p === "/user_management/organization_memberships") {
        const u = Object.values(USERS).find((x) => x.id === url.searchParams.get("user_id"));
        return send(res, 200, { object: "list", data: (u ? u.m : []).map(([o, role]) => ({
          object: "organization_membership", organization_id: o, organization_name: ORG_NAME[o], status: "active", role: { slug: role }, roles: [{ slug: role }],
        })) });
      }
      if (p === "/user_management/sessions/logout") {
        revoked.add(url.searchParams.get("session_id"));
        res.writeHead(302, { Location: url.searchParams.get("return_to") || "/" }); return res.end();
      }
      if (p === `/sso/jwks/${CLIENT_ID}`) return send(res, 200, { keys: [jwk] });
      return send(res, 404, { error: "not found" });
    } catch (err) {
      return send(res, 500, { error: String(err) });
    }
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  return { server, close: () => new Promise((ok) => server.close(ok)) };
}
