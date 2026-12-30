/**
 * April Gate — operator session: cookie → verified identity, organization, role.
 *
 * The sealed cookie `ag_session` holds ONLY { at, rt, org }: the WorkOS access
 * and refresh tokens and the current WorkOS organization ID. Everything else
 * (organization name and status, the user's email) comes from D1.
 *
 * loadSession() verifies the access token on every request, refreshes it when
 * it has expired (returning a new Set-Cookie), and resolves the organization
 * in D1. An organization WorkOS knows but D1 doesn't is refused: only the
 * organizations we registered (scripts/migrate-orgs.mjs) get any access.
 */
import { seal, unseal, readCookie, cookie, clearCookie } from "./seal.js";
import { verifyAccessToken, refreshTokens } from "./workos.js";

export const SESSION_COOKIE = "ag_session";
export const STATE_COOKIE = "ag_auth_state";
const SESSION_PURPOSE = "session";
const SESSION_MAX_AGE = 30 * 24 * 3600; // the WorkOS session's own expiry is what really ends it

export const ROLES = ["admin", "operator", "viewer", "staff"];

export function sessionCookie(value) { return cookie(SESSION_COOKIE, value, { maxAge: SESSION_MAX_AGE }); }
export const clearSessionCookie = () => clearCookie(SESSION_COOKIE);

export async function sealSession(env, { at, rt, org }) {
  return seal({ at, rt, org }, env.WORKOS_COOKIE_PASSWORD, SESSION_PURPOSE);
}
export async function readSession(env, request) {
  const v = await unseal(readCookie(request, SESSION_COOKIE), env.WORKOS_COOKIE_PASSWORD, SESSION_PURPOSE);
  return v && typeof v.at === "string" && typeof v.rt === "string" ? v : null;
}

/**
 * Role slugs from the access token claims (`role`, and `roles` when present).
 * WorkOS gives roles defined inside one organization an "org-" prefix
 * (org-viewer); environment roles have none (viewer). Both mean the same here.
 * Anything else (e.g. WorkOS's default `member`) grants nothing.
 */
export function rolesFrom(claims) {
  const set = new Set();
  const add = (r) => { if (typeof r === "string") set.add(r.startsWith("org-") ? r.slice(4) : r); };
  add(claims.role);
  if (Array.isArray(claims.roles)) claims.roles.forEach(add);
  return [...set].filter((r) => ROLES.includes(r));
}

/**
 * What this session may do in its current organization. Server-side rules
 * (section 5/6 of the WorkOS sign-in instructions):
 *   viewer   read
 *   operator viewer + create/edit deployments, device setup
 *   admin    operator + alert contacts, invitations
 *   staff    April Gate staff: read, create test deployments (choosing
 *            devnet or mainnet) and set up devices in every organization;
 *            audited. Decided 2026-12-30 (founder).
 *   Organization roles (admin, operator) never choose the network: their
 *     deployments go to the organization's default network (mainnet).
 *   demo organization: only April Gate staff write (create demo deployments,
 *     set up demo devices). Everyone else, including the shared demo login,
 *     is read-only whatever the role. Decided 2026-12-13 (founder).
 */
export function permissions(roles, orgStatus) {
  const has = (r) => roles.includes(r);
  const demo = orgStatus === "demo";
  const member = has("admin") || has("operator") || has("viewer") || has("staff");
  return {
    read: member,
    writeDeployments: has("staff") || (!demo && (has("admin") || has("operator"))),
    deviceSetup: has("staff") || (!demo && (has("admin") || has("operator"))),
    admin: !demo && has("admin"),
    // Device GPS: never the viewer role (the shared demo login is a viewer).
    location: has("admin") || has("operator") || has("staff"),
  };
}

/** The role shown in the UI and written to the audit log. */
export const primaryRole = (roles) => ["admin", "operator", "staff", "viewer"].find((r) => roles.includes(r)) || null;

/**
 * → { auth, setCookie } when signed in to a known organization;
 *   { auth: null, reason, setCookie } otherwise (setCookie clears a dead session).
 */
export async function loadSession(env, request) {
  const s = await readSession(env, request);
  if (!s) return { auth: null, reason: "no session" };

  let tokens = { at: s.at, rt: s.rt, org: s.org };
  let setCookie = null;
  let v = await verifyAccessToken(env, tokens.at);
  if (!v.ok && v.expired) {
    try {
      const r = await refreshTokens(env, tokens.rt, tokens.org, request);
      tokens = { at: r.access_token, rt: r.refresh_token, org: r.organization_id || tokens.org };
      v = await verifyAccessToken(env, tokens.at);
      if (v.ok) setCookie = sessionCookie(await sealSession(env, tokens));
    } catch {
      return { auth: null, reason: "refresh failed", setCookie: clearSessionCookie() };
    }
  }
  if (!v.ok) return { auth: null, reason: v.reason, setCookie: clearSessionCookie() };

  const claims = v.claims;
  const workosOrgId = claims.org_id || tokens.org;
  if (!workosOrgId || (tokens.org && claims.org_id && claims.org_id !== tokens.org)) {
    return { auth: null, reason: "no organization", setCookie };
  }
  const row = await env.WAITLIST_DB.prepare(
    `SELECT o.id, o.workos_org_id, o.name, o.status,
            (SELECT email FROM auth_users WHERE workos_user_id = ?) AS email,
            EXISTS (SELECT 1 FROM auth_revoked_sessions WHERE sid = ?) AS revoked
       FROM organizations o WHERE o.workos_org_id = ?`
  ).bind(claims.sub, claims.sid, workosOrgId).first();
  if (row && row.revoked) return { auth: null, reason: "signed out", setCookie: clearSessionCookie() };
  if (!row) return { auth: null, reason: "unknown organization", setCookie };

  const roles = rolesFrom(claims);
  const can = permissions(roles, row.status);
  if (!can.read) return { auth: null, reason: "no role", setCookie };

  return {
    setCookie,
    auth: {
      userId: claims.sub,
      sessionId: claims.sid,
      email: row.email || null,
      orgId: row.id,
      workosOrgId: row.workos_org_id,
      orgName: row.name,
      orgStatus: row.status,
      roles,
      role: primaryRole(roles),
      can,
      staffView: roles.includes("staff") && row.status !== "demo",
      refreshToken: tokens.rt,
    },
  };
}
