#!/usr/bin/env node
/**
 * April Gate staff only: register a device's identity key (V3, W2).
 *
 *   node scripts/register-device-identity.mjs "<AG-IDENTITY line>" [--remote] [--replace] [--by <name>]
 *
 * The line comes from the device's serial console at boot:
 *   AG-IDENTITY serial=<hex> device_id=<id> identity_pub=<b64url 65-byte P-256 point>
 * Validates the key is a real uncompressed P-256 point, then inserts it with
 * `wrangler d1 execute` (local D1 by default, production with --remote).
 * Refuses to overwrite a registered serial unless --replace is given.
 */
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); if (i < 0) return false; args.splice(i, 1); return true; };
const opt = (f) => { const i = args.indexOf(f); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const remote = flag("--remote");
const replace = flag("--replace");
const by = opt("--by") || process.env.USER || "staff";
const line = args.join(" ");

function die(msg) { console.error("✗ " + msg); process.exit(1); }

const fields = Object.fromEntries([...line.matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
if (!/AG-IDENTITY/.test(line)) die('Pass the whole "AG-IDENTITY serial=… device_id=… identity_pub=…" line.');
const serial = (fields.serial || "").toLowerCase();
const deviceId = fields.device_id || "";
const pub = fields.identity_pub || "";
if (!/^[0-9a-f]{4,64}$/.test(serial)) die("serial must be lowercase hex.");
if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(deviceId)) die("device_id has unexpected characters.");
if (!/^[A-Za-z0-9_-]+$/.test(pub)) die("identity_pub must be base64url.");
const raw = Buffer.from(pub.replace(/-/g, "+").replace(/_/g, "/"), "base64");
if (raw.length !== 65 || raw[0] !== 0x04) die("identity_pub must be a 65-byte uncompressed P-256 point.");
try {
  await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
} catch { die("identity_pub is not a valid point on P-256."); }
if (!/^[A-Za-z0-9 ._@-]{1,64}$/.test(by)) die("--by has unexpected characters.");

const where = remote ? ["--remote"] : ["--local"];
const d1 = (sql) => JSON.parse(execFileSync("npx",
  ["wrangler", "d1", "execute", "aprilgate-waitlist", ...where, "--json", "--command", sql],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }))[0];

// Values are validated above to safe character sets, so inlining is safe here.
const existing = d1(`SELECT serial, device_id, identity_pub FROM device_identity WHERE serial='${serial}'`).results[0];
if (existing && !replace) {
  die(`serial ${serial} is already registered (device_id ${existing.device_id}). ` +
      (existing.identity_pub === pub ? "Same key — nothing to do." : "DIFFERENT key — check the device; use --replace only if you are sure."));
}
d1(`INSERT INTO device_identity (serial, identity_pub, device_id, registered_by, registered_at)
    VALUES ('${serial}', '${pub}', '${deviceId}', '${by}', datetime('now'))
    ON CONFLICT(serial) DO UPDATE SET identity_pub=excluded.identity_pub, device_id=excluded.device_id,
      registered_by=excluded.registered_by, registered_at=excluded.registered_at`);
console.log(`✓ registered ${serial} (${deviceId}) in ${remote ? "PRODUCTION" : "local"} D1, name AG-${serial.slice(-4).toUpperCase()}`);
