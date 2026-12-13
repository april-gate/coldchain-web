/**
 * April Gate — POST /auth/switch  { organization_id: "org_…" }
 * Moves the session into another organization the user belongs to, by
 * refreshing the WorkOS session into it (WorkOS refuses non-members). The
 * target must also be registered in D1. Recorded as `switch_org`.
 * POST only: with a SameSite=Lax cookie, another site can't trigger it.
 */
import { refreshTokens } from "../../server/auth/workos.js";
import { loadSession, sealSession, sessionCookie } from "../../server/auth/session.js";
import { audit } from "../../server/auth/audit.js";
import { json } from "../../server/auth/http.js";

const ORG_ID = /^org_[A-Za-z0-9]{10,40}$/;

export async function onRequestPost({ request, env }) {
  const { auth, setCookie } = await loadSession(env, request);
  if (!auth) return json({ ok: false, error: "Sign in first." }, 401, setCookie ? { "Set-Cookie": setCookie } : {});

  let body;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON body." }, 400); }
  const target = body && body.organization_id;
  if (typeof target !== "string" || !ORG_ID.test(target)) return json({ ok: false, error: "Invalid organization." }, 400);
  if (target === auth.workosOrgId) return json({ ok: true, organization_id: target });

  const known = await env.WAITLIST_DB.prepare("SELECT id FROM organizations WHERE workos_org_id = ?").bind(target).first();
  if (!known) return json({ ok: false, error: "That organization isn't available." }, 404);

  let r;
  try {
    r = await refreshTokens(env, auth.refreshToken, target, request);
  } catch (err) {
    console.error("[auth] switch refused:", err && err.code, err && err.message);
    const mfa = err && /mfa/i.test(String(err.code || ""));
    return json({ ok: false, error: mfa ? "This organization requires MFA. Sign out and sign in to it again." : "You can't switch to that organization." }, 403);
  }
  const sc = sessionCookie(await sealSession(env, { at: r.access_token, rt: r.refresh_token, org: r.organization_id || target }));
  const next = await loadSession(env, new Request(request.url, { headers: { Cookie: sc.split(";")[0] } }));
  if (!next.auth) return json({ ok: false, error: "You have no role in that organization." }, 403);
  await audit(env, next.auth, "switch_org", target, { from: auth.workosOrgId });
  return json({ ok: true, organization_id: target }, 200, { "Set-Cookie": sc });
}
