/**
 * April Gate — /operator/shipment/<shipment_id> pretty URL.
 * Cloudflare Pages Function. Serves the shipment detail page (URL preserved);
 * its client JS reads the id from the path. See functions/verify/[id].js for
 * why a Function is used instead of a static _redirects rewrite.
 *
 * Runs behind functions/operator/_middleware.js (signed in). The page is read
 * from the static assets directly (env.ASSETS), not over the network: a
 * network fetch wouldn't carry the visitor's session and would get the login
 * redirect. The page's API calls are organization-scoped, so another
 * organization's ID shows "not found".
 */
export async function onRequestGet({ request, env }) {
  const res = await env.ASSETS.fetch(new URL("/operator/shipment", request.url));
  return new Response(res.body, {
    status: res.status === 200 ? 200 : res.status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
