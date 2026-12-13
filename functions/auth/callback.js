/**
 * April Gate — GET /auth/callback?code=…&state=…
 * Checks `state` against the sealed state cookie, exchanges the code with
 * WorkOS, verifies the access token, requires an organization April Gate has
 * registered, records the user's email, writes `sign_in` to the audit log,
 * sets the sealed session cookie and redirects to return_to.
 */
import { unseal, readCookie, clearCookie, cookie } from "../../server/auth/seal.js";

const RETRY_COOKIE = "ag_auth_retry";
import { authenticateWithCode, verifyAccessToken, requireConfig, logoutUrl } from "../../server/auth/workos.js";
import { sealSession, sessionCookie, STATE_COOKIE, loadSession } from "../../server/auth/session.js";
import { audit } from "../../server/auth/audit.js";
import { redirect, page } from "../../server/auth/http.js";

export async function onRequestGet({ request, env }) {
  try { requireConfig(env); } catch {
    return page("Sign-in isn't set up", "Operator sign-in is not configured on this server yet.", 503);
  }
  const url = new URL(request.url);
  const clearState = clearCookie(STATE_COOKIE, "/auth");

  if (url.searchParams.get("error")) {
    return page("Sign-in didn't complete", "WorkOS reported: " + (url.searchParams.get("error_description") || url.searchParams.get("error")), 400, [clearState]);
  }
  const saved = await unseal(readCookie(request, STATE_COOKIE), env.WORKOS_COOKIE_PASSWORD, "auth-state");
  const code = url.searchParams.get("code");
  if (!saved || !code || saved.state !== url.searchParams.get("state") || !(saved.exp > Date.now())) {
    // A sign-in that began on WorkOS's side (password-reset or invitation email,
    // a bookmarked AuthKit page) arrives without our state. Never exchange that
    // code (login CSRF); start a fresh sign-in instead. AuthKit already has the
    // user's session, so this completes without asking again. One retry only.
    if (!readCookie(request, RETRY_COOKIE)) {
      return redirect("/auth/login?return_to=%2Foperator%2F", [clearState, cookie(RETRY_COOKIE, "1", { maxAge: 120, path: "/auth" })]);
    }
    return page("Sign-in expired", "This sign-in link is no longer valid. Please sign in again.", 400, [clearState, clearCookie(RETRY_COOKIE, "/auth")]);
  }

  let result;
  try {
    result = await authenticateWithCode(env, code, request);
  } catch (err) {
    console.error("[auth] code exchange failed:", err && err.message);
    return page("Sign-in failed", "We couldn't complete your sign-in. Please try again.", 400, [clearState]);
  }
  const v = await verifyAccessToken(env, result.access_token);
  if (!v.ok) return page("Sign-in failed", "We couldn't verify your sign-in. Please try again.", 400, [clearState]);

  // Refused sign-ins never get our cookie, so "Sign out" must end the WorkOS
  // session itself, or AuthKit would sign the same account straight back in.
  const endWorkOS = logoutUrl(env, v.claims.sid, new URL("/", request.url).toString());
  const org = result.organization_id || v.claims.org_id;
  if (!org) {
    return page("No organization", "Your account isn't a member of an organization yet. Ask your administrator for an invitation.", 403, [clearState], endWorkOS);
  }
  if (result.user && result.user.email) {
    await env.WAITLIST_DB.prepare(
      `INSERT INTO auth_users (workos_user_id, email, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(workos_user_id) DO UPDATE SET email = excluded.email, updated_at = excluded.updated_at`
    ).bind(result.user.id, String(result.user.email).slice(0, 320)).run();
  }

  const sealed = await sealSession(env, { at: result.access_token, rt: result.refresh_token, org });
  const sc = sessionCookie(sealed);
  // Resolve the organization as later requests will, so an unregistered one fails here.
  const probe = new Request(request.url, { headers: { Cookie: sc.split(";")[0] } });
  const { auth, reason } = await loadSession(env, probe);
  if (!auth) {
    console.error("[auth] sign-in refused:", reason, "org", org, "role", v.claims.role || "(none)");
    const sent = [v.claims.role, ...(Array.isArray(v.claims.roles) ? v.claims.roles : [])].filter(Boolean);
    return page("No access", reason === "unknown organization"
      ? "Your organization isn't set up in April Gate yet. Please contact April Gate."
      : `WorkOS signed you in with the role "${[...new Set(sent)].join(", ") || "none"}" in this organization. ` +
        "The portal needs viewer, operator, admin or staff. Ask your administrator to change your role, then sign in again.",
      403, [clearState], endWorkOS);
  }
  await audit(env, auth, "sign_in", null, { method: result.authentication_method || null });
  return redirect(saved.returnTo || "/operator/", [sc, clearState, clearCookie(RETRY_COOKIE, "/auth")]);
}
