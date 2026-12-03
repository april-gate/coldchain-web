/**
 * April Gate — WiFi provisioning for long term monitors (V3).
 *
 * Pure module: WebCrypto only, no DOM, no dependencies, no third-party code.
 * Runs in the browser (create form, device-setup page), in Workers (create
 * route) and in Node (tests).
 *
 * The org's PROVISIONING KEY is an Ed25519 key pair generated in the browser.
 * April Gate stores only the public half (in the monitor's committed config,
 * config v3.1). The private half lives in the org's password manager. It
 * authorizes exactly one device operation: set_wifi.
 *
 * Private key handling: never logged, never persisted, never put in a URL or
 * sent to any server. Functions here take it as a CryptoKey or as the text the
 * operator pastes, and return nothing derived from it except signatures.
 *
 * ── Bluetooth protocol "ag-prov/1" (JSON messages; the firmware must match) ──
 *  1. Device proves itself first.
 *     → { type:"hello", challenge }                         challenge: 32 random bytes, b64url
 *     ← { type:"hello", device_id, serial, identity_pub, signature, visible_networks:[ssid…] }
 *       identity_pub: device identity key, P-256, raw uncompressed point, b64url
 *       signature:    ECDSA P-256 / SHA-256, raw r‖s, over HELLO_TAG ‖ challenge ‖ utf8(device_id)
 *     The portal compares identity_pub with the key registered for `serial`
 *     and verifies the signature. Any mismatch stops the session before any
 *     WiFi data exists.
 *  2. Operator proves the provisioning key, for exactly one payload.
 *     → { type:"get_challenge" }
 *     ← { type:"challenge", challenge }                     fresh, single-use, 32 bytes
 *     → { type:"set_wifi", challenge, payload, signature }
 *       payload:   { eph_pub, iv, ct } — WiFi list encrypted to the device:
 *                  ECDH(P-256 ephemeral, identity_pub) → HKDF-SHA-256
 *                  (salt = challenge, info = "AG-WIFI-V1" ‖ device_id)
 *                  → AES-256-GCM (AAD = device_id).
 *                  Plaintext: {"networks":[{"ssid","password"}…]}, ≤ 4 networks;
 *                  an empty list removes all networks.
 *       signature: Ed25519 over challenge ‖ utf8(device_id) ‖ 0x00 ‖ "set_wifi" ‖ 0x00
 *                  ‖ sha256(utf8(eph_pub + "." + iv + "." + ct))
 *     ← { type:"result", ok:true, ssids:[…] }  |  { type:"result", ok:false, error }
 *  The device accepts no other operation. Errors: unsupported_operation,
 *  challenge_used, bad_signature, bad_payload, rate_limited.
 */

export const PROTOCOL = "ag-prov/1";
export const OP_SET_WIFI = "set_wifi";
export const MAX_WIFI_NETWORKS = 4;
export const PRIVATE_KEY_PREFIX = "AGPK1-";

const te = new TextEncoder();
const HELLO_TAG = te.encode("AG-HELLO-V1\0");
const WIFI_INFO = "AG-WIFI-V1";

// PKCS#8 header for a raw 32-byte Ed25519 seed (RFC 8410).
const PKCS8_ED25519 = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export const b64u = {
  enc(bytes) {
    let s = "";
    for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str) {
    if (typeof str !== "string" || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error("not base64url");
    const s = str.replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(s + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  },
};

export function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

// ── Provisioning key ─────────────────────────────────────────────────────────

/** Fingerprint of a provisioning public key: sha256(raw 32 bytes), hex. */
export async function keyFingerprint(publicKeyB64u) {
  return hex(await sha256(parseProvisioningPublicKey(publicKeyB64u)));
}
export const fingerprintShort = (fp) => (fp ? fp.slice(0, 8) + "…" : "—");

/** Validate a provisioning public key (base64url of 32 raw bytes). */
export function parseProvisioningPublicKey(publicKeyB64u) {
  let raw;
  try { raw = b64u.dec(publicKeyB64u); } catch { raw = null; }
  if (!raw || raw.length !== 32) throw new Error("Provisioning key must be a 32-byte Ed25519 public key.");
  return raw;
}

/**
 * Generate a provisioning key pair in this browser.
 * Returns the text of the private key (shown once, for the password manager),
 * the public key and its fingerprint. Nothing is stored.
 */
export async function generateProvisioningKey() {
  const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const publicKey = b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey));
  return {
    privateKeyText: PRIVATE_KEY_PREFIX + jwk.d,
    publicKey,
    fingerprint: await keyFingerprint(publicKey),
  };
}

/** Does this text contain a provisioning private key? (Used to refuse it server-side.) */
export const containsPrivateKey = (text) => typeof text === "string" && text.includes(PRIVATE_KEY_PREFIX);

/**
 * Load a private key the operator pasted or loaded from a file.
 * Returns { signingKey (non-extractable CryptoKey), publicKey, fingerprint }.
 */
export async function loadProvisioningKey(text) {
  const m = typeof text === "string" && text.match(/AGPK1-([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/);
  if (!m) throw new Error("That doesn't look like an April Gate provisioning key (it starts with AGPK1-).");
  const seed = b64u.dec(m[1]);
  if (seed.length !== 32) throw new Error("That provisioning key is damaged.");
  const pkcs8 = concatBytes(PKCS8_ED25519, seed);
  // Extractable once, only to read the public half; then re-imported locked.
  const tmp = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  const publicKey = (await crypto.subtle.exportKey("jwk", tmp)).x;
  const signingKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  pkcs8.fill(0); seed.fill(0);
  return { signingKey, publicKey, fingerprint: await keyFingerprint(publicKey) };
}

// ── Messages ─────────────────────────────────────────────────────────────────

export const helloMessage = (challenge, deviceId) => concatBytes(HELLO_TAG, challenge, te.encode(deviceId));

export const payloadHash = (payload) =>
  sha256(te.encode(`${payload.eph_pub}.${payload.iv}.${payload.ct}`));

export const setWifiMessage = (challenge, deviceId, hash) =>
  concatBytes(challenge, te.encode(deviceId), [0], te.encode(OP_SET_WIFI), [0], hash);

export class NotGenuineError extends Error {
  constructor() { super("This doesn't appear to be a genuine April Gate device."); this.name = "NotGenuineError"; }
}
export class DeviceError extends Error {
  constructor(code) {
    super(DEVICE_ERRORS[code] || `The device refused the change (${code}).`);
    this.name = "DeviceError"; this.code = code;
  }
}
const DEVICE_ERRORS = {
  bad_signature: "The device rejected the provisioning key. Check that you loaded your organization's key.",
  challenge_used: "The device rejected a reused request. Try again.",
  rate_limited: "Too many failed attempts. The device is pausing before it accepts another try.",
  bad_payload: "The device couldn't read the WiFi settings. Try again.",
  unsupported_operation: "The device doesn't allow that operation.",
};

// ── Portal side of a session ────────────────────────────────────────────────

/**
 * Step 1. Ask the device to prove it is genuine.
 * `transport.request(msg)` sends one message and resolves with the reply.
 * `registry(serial)` resolves with the identity key registered for that serial
 * (b64url) or null. Throws NotGenuineError before any WiFi data exists.
 */
export async function discoverDevice(transport, registry) {
  const challenge = randomBytes(32);
  const hello = await transport.request({ type: "hello", protocol: PROTOCOL, challenge: b64u.enc(challenge) });
  if (!hello || hello.type !== "hello" || typeof hello.device_id !== "string" || typeof hello.serial !== "string") {
    throw new NotGenuineError();
  }
  const registered = await registry(hello.serial);
  if (!registered || registered !== hello.identity_pub) throw new NotGenuineError();
  let ok = false;
  try {
    const pub = await crypto.subtle.importKey("raw", b64u.dec(registered),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub,
      b64u.dec(hello.signature), helloMessage(challenge, hello.device_id));
  } catch { ok = false; }
  if (!ok) throw new NotGenuineError();
  return {
    device_id: hello.device_id,
    serial: hello.serial,
    identity_pub: registered,
    visible_networks: Array.isArray(hello.visible_networks)
      ? hello.visible_networks.filter((s) => typeof s === "string").slice(0, 20) : [],
  };
}

/** Validate the WiFi list typed by the operator. Returns { ok, networks } or { ok:false, error }. */
export function validateNetworks(rows) {
  const networks = [];
  for (const r of rows || []) {
    const ssid = typeof r?.ssid === "string" ? r.ssid.trim() : "";
    const password = typeof r?.password === "string" ? r.password : "";
    if (!ssid && !password) continue;
    if (!ssid) return { ok: false, error: "Enter the network name (SSID) for each password." };
    if (ssid.length > 32) return { ok: false, error: "Network names are at most 32 characters." };
    if (!password) return { ok: false, error: `Enter the password for "${ssid}".` };
    if (password.length < 8 || password.length > 63) return { ok: false, error: `The password for "${ssid}" must be 8–63 characters.` };
    networks.push({ ssid, password });
  }
  if (networks.length > MAX_WIFI_NETWORKS) return { ok: false, error: `At most ${MAX_WIFI_NETWORKS} networks.` };
  return { ok: true, networks };
}

async function wifiKey(sharedBits, challenge, deviceId, usage) {
  const hk = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: challenge, info: te.encode(WIFI_INFO + deviceId) },
    hk, { name: "AES-GCM", length: 256 }, false, [usage]);
}

/** Encrypt the WiFi list to the device's identity key. */
export async function encryptWifi(networks, identityPubB64u, challenge, deviceId) {
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const devicePub = await crypto.subtle.importKey("raw", b64u.dec(identityPubB64u),
    { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: devicePub }, eph.privateKey, 256);
  const key = await wifiKey(shared, challenge, deviceId, "encrypt");
  const iv = randomBytes(12);
  const pt = te.encode(JSON.stringify({ networks }));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(deviceId) }, key, pt);
  pt.fill(0);
  return {
    eph_pub: b64u.enc(await crypto.subtle.exportKey("raw", eph.publicKey)),
    iv: b64u.enc(iv),
    ct: b64u.enc(ct),
  };
}

/** Device side of the encryption (used by the mock device; firmware does the same). */
export async function decryptWifi(payload, identityEcdhPrivateKey, challenge, deviceId) {
  const ephPub = await crypto.subtle.importKey("raw", b64u.dec(payload.eph_pub),
    { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: ephPub }, identityEcdhPrivateKey, 256);
  const key = await wifiKey(shared, challenge, deviceId, "decrypt");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64u.dec(payload.iv), additionalData: te.encode(deviceId) }, key, b64u.dec(payload.ct));
  return JSON.parse(new TextDecoder().decode(pt)).networks;
}

/**
 * Step 2. Send one WiFi list, authorized by one signature over one fresh
 * challenge. Throws DeviceError with the device's reason on refusal.
 */
export async function sendWifi(transport, device, signingKey, networks) {
  const v = validateNetworks(networks);
  if (!v.ok) throw new Error(v.error);
  const reply = await transport.request({ type: "get_challenge" });
  let challenge;
  try { challenge = b64u.dec(reply?.challenge); } catch { challenge = null; }
  if (!challenge || challenge.length !== 32) throw new Error("The device sent an invalid challenge.");
  const payload = await encryptWifi(v.networks, device.identity_pub, challenge, device.device_id);
  const msg = setWifiMessage(challenge, device.device_id, await payloadHash(payload));
  const signature = b64u.enc(await crypto.subtle.sign({ name: "Ed25519" }, signingKey, msg));
  const res = await transport.request({ type: OP_SET_WIFI, challenge: reply.challenge, payload, signature });
  if (!res || res.type !== "result") throw new Error("The device sent an unexpected reply.");
  if (!res.ok) throw new DeviceError(res.error);
  return { ssids: Array.isArray(res.ssids) ? res.ssids.filter((s) => typeof s === "string") : [] };
}

/**
 * Real Bluetooth transport. Not available until the device firmware
 * implements ag-prov/1 over BLE; the page keeps Discover behind a flag and uses
 * the mock device (provisioning-mock.js) meanwhile.
 */
export async function connectBluetoothDevice() {
  throw new Error("Bluetooth setup needs device firmware support, which isn't released yet.");
}
