/**
 * April Gate — /operator/* access control (pages and their scripts).
 *
 *   no session            → 302 /auth/login?return_to=<this page>
 *   device setup page     → needs permission `deviceSetup`
 *   new deployment page   → needs permission `writeDeployments`
 *   April Gate staff      → every page view goes to the audit log
 *
 * Responses are never cached, so after sign-out the back button can't show a
 * protected page from cache.
 */
import { loadSession } from "../../server/auth/session.js";
import { audit } from "../../server/auth/audit.js";
import { redirect, page } from "../../server/auth/http.js";

const PAGE_NEEDS = [
  [/^\/operator\/device-setup(\.html)?$/, "deviceSetup", "Device setup isn't available for your role in this organization."],
  [/^\/operator\/new-shipment(\.html)?$/, "writeDeployments", "Creating deployments isn't available for your role in this organization."],
];
const isDocument = (path) => !/\.(js|css|png|jpg|svg|ico|json|map|woff2?)$/i.test(path);

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const path = url.pathname;

  let session;
  try {
    session = await loadSession(context.env, context.request);
  } catch (err) {
    console.error("[auth] session check failed:", err && err.message);
    return page("Sign-in unavailable", "We couldn't check your session. Please try again shortly.", 503);
  }
  const cookies = session.setCookie ? [session.setCookie] : [];
  if (!session.auth) {
    if (!isDocument(path)) return new Response("Sign in required.", { status: 401, headers: { "Cache-Control": "no-store" } });
    const back = path + url.search;
    return redirect("/auth/login?return_to=" + encodeURIComponent(back), cookies);
  }
  const auth = session.auth;

  for (const [re, perm, msg] of PAGE_NEEDS) {
    if (re.test(path) && !auth.can[perm]) return page("Not available", msg, 403, cookies);
  }
  context.data.auth = auth;
  const res = await context.next();
  // Log pages actually shown (200), not the .html → clean-URL redirect hop.
  if (auth.roles.includes("staff") && isDocument(path) && res.status === 200) await audit(context.env, auth, "view", path);
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-store");
  for (const c of cookies) out.headers.append("Set-Cookie", c);
  return out;
}
