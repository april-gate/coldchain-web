/**
 * April Gate — GET /auth/logout
 * Clears the session cookie, records `sign_out`, and ends the session at
 * WorkOS (its logout URL revokes the session and returns to the home page,
 * which must be the sign-out redirect configured in the WorkOS dashboard).
 */
import { decodeClaims, logoutUrl } from "../../server/auth/workos.js";
import { loadSession, readSession, clearSessionCookie } from "../../server/auth/session.js";
import { audit } from "../../server/auth/audit.js";
import { redirect } from "../../server/auth/http.js";

export async function onRequestGet({ request, env }) {
  const home = new URL("/", request.url).toString();
  if (!env.WORKOS_COOKIE_PASSWORD) return redirect(home, [clearSessionCookie()]);

  const s = await readSession(env, request).catch(() => null);
  const { auth } = await loadSession(env, request).catch(() => ({ auth: null }));
  if (auth) await audit(env, auth, "sign_out");

  const sid = s && decodeClaims(s.at) && decodeClaims(s.at).sid;
  // The cookie value is sealed by us, so its sid is ours to revoke. A copied
  // cookie stops working at once, not when its access token expires.
  if (sid && /^[A-Za-z0-9_]{5,80}$/.test(sid)) {
    await env.WAITLIST_DB.prepare("INSERT OR IGNORE INTO auth_revoked_sessions (sid) VALUES (?)").bind(sid).run()
      .catch((err) => console.error("[auth] revoke failed:", err && err.message));
  }
  const to = sid && env.WORKOS_CLIENT_ID ? logoutUrl(env, sid, home) : home;
  return redirect(to, [clearSessionCookie()]);
}
