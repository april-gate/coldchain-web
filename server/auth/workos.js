/**
 * April Gate — WorkOS AuthKit over REST (fetch + Web Crypto, no SDK).
 *
 * Endpoints (https://workos.com/docs/reference/authkit):
 *   GET  /user_management/authorize                   hosted sign-in (AuthKit)
 *   POST /user_management/authenticate                code → tokens; refresh_token → tokens
 *                                                      (refresh with organization_id switches org)
 *   GET  /user_management/sessions/logout              ends the session, redirects to return_to
 *   GET  /user_management/organization_memberships     a user's organizations (for the switcher)
 *   GET  /sso/jwks/<client_id>                         keys that sign access tokens (RS256)
 *
 * env: WORKOS_API_KEY, WORKOS_CLIENT_ID, WORKOS_REDIRECT_URI,
 *      WORKOS_API_BASE (optional; tests point it at a mock server).
 */
const DEFAULT_BASE = "https://api.workos.com";
const CLOCK_SKEW_S = 30;
const JWKS_TTL_MS = 10 * 60 * 1000;

export const apiBase = (env) => (env.WORKOS_API_BASE || DEFAULT_BASE).replace(/\/+$/, "");

export function requireConfig(env) {
  for (const k of ["WORKOS_API_KEY", "WORKOS_CLIENT_ID", "WORKOS_REDIRECT_URI", "WORKOS_COOKIE_PASSWORD"]) {
    if (!env[k]) throw new Error(`${k} is not configured.`);
  }
}

export function authorizationUrl(env, state) {
  const u = new URL(apiBase(env) + "/user_management/authorize");
  u.searchParams.set("client_id", env.WORKOS_CLIENT_ID);
  u.searchParams.set("redirect_uri", env.WORKOS_REDIRECT_URI);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("provider", "authkit");
  u.searchParams.set("state", state);
  return u.toString();
}

export function logoutUrl(env, sessionId, returnTo) {
  const u = new URL(apiBase(env) + "/user_management/sessions/logout");
  u.searchParams.set("session_id", sessionId);
  if (returnTo) u.searchParams.set("return_to", returnTo);
  return u.toString();
}

export class WorkOSError extends Error {
  constructor(status, body) {
    super((body && (body.message || body.error_description || body.error || body.code)) || `WorkOS request failed (${status})`);
    this.status = status;
    this.code = body && (body.code || body.error);
  }
}

async function call(env, path, { method = "GET", body, query } = {}) {
  const u = new URL(apiBase(env) + path);
  for (const [k, v] of Object.entries(query || {})) if (v != null) u.searchParams.set(k, v);
  const res = await fetch(u, {
    method,
    headers: {
      Authorization: `Bearer ${env.WORKOS_API_KEY}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
      Accept: "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) throw new WorkOSError(res.status, data);
  return data;
}

const clientInfo = (request) => request ? {
  ip_address: request.headers.get("CF-Connecting-IP") || undefined,
  user_agent: (request.headers.get("User-Agent") || "").slice(0, 500) || undefined,
} : {};

/** Exchange the callback code. → { user, organization_id, access_token, refresh_token, ... } */
export function authenticateWithCode(env, code, request) {
  return call(env, "/user_management/authenticate", {
    method: "POST",
    body: { client_id: env.WORKOS_CLIENT_ID, client_secret: env.WORKOS_API_KEY, grant_type: "authorization_code", code, ...clientInfo(request) },
  });
}

/** New tokens from a refresh token; with organizationId, into that organization. */
export function refreshTokens(env, refreshToken, organizationId, request) {
  return call(env, "/user_management/authenticate", {
    method: "POST",
    body: {
      client_id: env.WORKOS_CLIENT_ID, client_secret: env.WORKOS_API_KEY, grant_type: "refresh_token",
      refresh_token: refreshToken, ...(organizationId ? { organization_id: organizationId } : {}), ...clientInfo(request),
    },
  });
}

/** Active memberships of a user: [{ organization_id, organization_name, role: {slug} }]. */
export async function listMemberships(env, userId) {
  const out = await call(env, "/user_management/organization_memberships", {
    query: { user_id: userId, statuses: "active", limit: "100" },
  });
  return (out && out.data) || [];
}

// ── Access token (JWT, RS256) ────────────────────────────────────────────────
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const jsonPart = (s) => JSON.parse(new TextDecoder().decode(fromB64url(s)));

/** Claims WITHOUT verifying. Only for reading our own token's `sid` at sign-out. */
export function decodeClaims(token) {
  try { return jsonPart(String(token).split(".")[1]); } catch { return null; }
}

const jwksCache = new Map(); // url -> { at, keys }
async function jwks(env, { force = false } = {}) {
  const url = `${apiBase(env)}/sso/jwks/${encodeURIComponent(env.WORKOS_CLIENT_ID)}`;
  const hit = jwksCache.get(url);
  if (!force && hit && Date.now() - hit.at < JWKS_TTL_MS) return hit.keys;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  const keys = ((await res.json()).keys || []).filter((k) => k.kty === "RSA");
  jwksCache.set(url, { at: Date.now(), keys });
  return keys;
}
export const _clearJwksCache = () => jwksCache.clear();

/**
 * Verify an access token. → { ok: true, claims } | { ok: false, expired?: true, reason }.
 * Checks: RS256 signature by a WorkOS key (kid), exp (with 30 s skew), sub and sid present.
 */
export async function verifyAccessToken(env, token, now = Date.now()) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  let header, claims;
  try { header = jsonPart(parts[0]); claims = jsonPart(parts[1]); } catch { return { ok: false, reason: "malformed" }; }
  if (header.alg !== "RS256") return { ok: false, reason: "alg" };

  let keys = await jwks(env);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) { keys = await jwks(env, { force: true }); jwk = keys.find((k) => k.kid === header.kid); }
  if (!jwk) return { ok: false, reason: "unknown key" };

  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!valid) return { ok: false, reason: "signature" };
  if (typeof claims.exp !== "number") return { ok: false, reason: "no exp" };
  if (claims.exp + CLOCK_SKEW_S < Math.floor(now / 1000)) return { ok: false, expired: true, reason: "expired", claims };
  if (!claims.sub || !claims.sid) return { ok: false, reason: "claims" };
  return { ok: true, claims };
}
