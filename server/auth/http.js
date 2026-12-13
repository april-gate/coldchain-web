/** April Gate — small HTTP helpers shared by the auth routes and middleware. */
export const NO_STORE = { "Cache-Control": "no-store" };

export function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...extra } });
}

/** Redirect carrying zero or more Set-Cookie headers. */
export function redirect(location, cookies = [], status = 302) {
  const h = new Headers({ Location: location, ...NO_STORE });
  for (const c of cookies) if (c) h.append("Set-Cookie", c);
  return new Response(null, { status, headers: h });
}

/** A small, self-contained HTML page (errors like "no organization"). */
export function page(title, message, status = 200, cookies = [], signOutHref = "/auth/logout") {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const h = new Headers({ "Content-Type": "text/html; charset=utf-8", ...NO_STORE });
  for (const c of cookies) if (c) h.append("Set-Cookie", c);
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — April Gate</title><link rel="stylesheet" href="/theme.css"><script src="/theme.js"></script>
<style>body{background:var(--bg);color:var(--ink);font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;padding:1rem}
main{max-width:34rem;background:var(--surface);border:1px solid var(--border);padding:2rem;border-radius:4px}h1{font-size:1.4rem;margin:0 0 .75rem}p{line-height:1.6;color:var(--ink-2)}
a{color:var(--accent)}</style></head><body><main><h1>${esc(title)}</h1><p>${esc(message)}</p>
<p><a href="/">Home</a> · <a href="${esc(signOutHref)}">Sign out</a></p></main></body></html>`, { status, headers: h });
}

/**
 * A same-site path to return to after sign-in, or the default. Only "/x..."
 * paths: no scheme, no "//host", no backslashes, no control characters.
 */
export function safeReturnTo(value, fallback = "/operator/") {
  if (typeof value !== "string" || value.length > 500) return fallback;
  if (!value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f]/.test(value)) return fallback;
  if (value.startsWith("/auth/")) return fallback;
  return value;
}

export function randomToken(bytes = 24) {
  const u8 = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
