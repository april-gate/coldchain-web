/**
 * April Gate — sealed (encrypted + authenticated) cookie values.
 *
 * AES-256-GCM with a key derived by HKDF-SHA-256 from WORKOS_COOKIE_PASSWORD
 * (32+ characters). Output: "v1." + base64url(iv ‖ ciphertext+tag). Tampering,
 * a different password or a wrong purpose all fail to unseal (→ null), never
 * throw. `purpose` separates the session cookie from the login-state cookie so
 * one can't be replayed as the other.
 */
const enc = new TextEncoder();
const dec = new TextDecoder();
const VERSION = "v1.";
export const MIN_PASSWORD_LENGTH = 32;

const b64url = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function keyFor(password, purpose) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`WORKOS_COOKIE_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("aprilgate-seal-v1"), info: enc.encode(purpose) },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
  );
}

/** Seal a JSON-serialisable value. */
export async function seal(value, password, purpose) {
  const key = await keyFor(password, purpose);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(value))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return VERSION + b64url(out);
}

/** Unseal, or null if missing, malformed, tampered or sealed with another key/purpose. */
export async function unseal(sealed, password, purpose) {
  if (typeof sealed !== "string" || !sealed.startsWith(VERSION)) return null;
  try {
    const raw = fromB64url(sealed.slice(VERSION.length));
    if (raw.length < 12 + 16) return null;
    const key = await keyFor(password, purpose);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
    return JSON.parse(dec.decode(pt));
  } catch {
    return null;
  }
}

// ── Cookies ──────────────────────────────────────────────────────────────────
export function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}

/** Set-Cookie value. HttpOnly, Secure, SameSite=Lax always. */
export function cookie(name, value, { maxAge, path = "/" } = {}) {
  let c = `${name}=${value}; Path=${path}; HttpOnly; Secure; SameSite=Lax`;
  if (maxAge != null) c += `; Max-Age=${maxAge}`;
  return c;
}
export const clearCookie = (name, path = "/") => cookie(name, "", { maxAge: 0, path });
