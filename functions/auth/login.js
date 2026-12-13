/**
 * April Gate — GET /auth/login[?return_to=/operator/...]
 * Sends the browser to WorkOS AuthKit's hosted sign-in. A CSRF `state` and the
 * (same-site) return path travel in a sealed, short-lived cookie scoped to
 * /auth. Already signed in → straight to return_to.
 */
import { seal, cookie } from "../../server/auth/seal.js";
import { authorizationUrl, requireConfig } from "../../server/auth/workos.js";
import { loadSession, STATE_COOKIE } from "../../server/auth/session.js";
import { redirect, safeReturnTo, randomToken, page } from "../../server/auth/http.js";

export async function onRequestGet({ request, env }) {
  try { requireConfig(env); } catch (err) {
    console.error("[auth] not configured:", err.message);
    return page("Sign-in isn't set up", "Operator sign-in is not configured on this server yet.", 503);
  }
  const returnTo = safeReturnTo(new URL(request.url).searchParams.get("return_to"));

  const { auth } = await loadSession(env, request).catch(() => ({ auth: null }));
  if (auth) return redirect(returnTo);

  const state = randomToken();
  const sealed = await seal({ state, returnTo, exp: Date.now() + 10 * 60 * 1000 }, env.WORKOS_COOKIE_PASSWORD, "auth-state");
  return redirect(authorizationUrl(env, state), [cookie(STATE_COOKIE, sealed, { maxAge: 600, path: "/auth" })]);
}
