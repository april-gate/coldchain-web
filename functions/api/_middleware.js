/**
 * April Gate — /api/* access control. DEFAULT DENY.
 *
 * Every API route needs a signed-in session in a registered organization,
 * except this explicit public list:
 *   /api/ingest            devices, authenticated by X-Ingest-Key (no session)
 *   /api/chain/history     public Solana transaction history (verify page)
 *   /api/chain/locate      public: which chain a shipment is on (verify page)
 *   /api/chain/rpc/devnet, /api/chain/rpc/mainnet
 *                          public read-only RPC relay (verify page, record page)
 *   /api/monitoring        first/last reading time only (verify page)
 *   /api/devices/identity  GET public identity keys; POST signed by the provisioning authority
 *
 * Protected routes get the session in context.data.auth and must still filter
 * every query by organization (server/org-data.js) and check write permissions.
 * No session → 401 JSON. Responses are never cached.
 */
import { loadSession } from "../../server/auth/session.js";
import { json } from "../../server/auth/http.js";

export const PUBLIC_API = new Set(["/api/ingest", "/api/chain/history", "/api/chain/locate", "/api/monitoring", "/api/devices/identity",
  "/api/chain/rpc/devnet", "/api/chain/rpc/mainnet"]);

export async function onRequest(context) {
  const path = new URL(context.request.url).pathname.replace(/\/+$/, "");
  if (PUBLIC_API.has(path)) return context.next();

  let session;
  try {
    session = await loadSession(context.env, context.request);
  } catch (err) {
    console.error("[auth] session check failed:", err && err.message);
    return json({ ok: false, error: "Could not check your session." }, 503);
  }
  const extra = session.setCookie ? { "Set-Cookie": session.setCookie } : {};
  if (!session.auth) return json({ ok: false, error: "Sign in required." }, 401, extra);

  context.data.auth = session.auth;
  const res = await context.next();
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-store");
  if (session.setCookie) out.headers.append("Set-Cookie", session.setCookie);
  return out;
}
