/**
 * April Gate — MOCK monitor device speaking ag-prov/1 (see provisioning.js).
 *
 * Mirrors the firmware rules (coldchain-firmware V3 BLE/WiFi doc, section 5):
 *   - hello: checks the protocol, proves identity (P-256) over the portal's
 *     challenge, reports visible and configured networks (names only)
 *   - get_challenge: one outstanding challenge, replaced by a new request,
 *     expires after 60 s
 *   - set_wifi, the only operation: rate limit → not_provisioned → consume
 *     challenge → verify signature → decrypt → validate → apply. The list is the
 *     complete new state; {ssid, keep:true} keeps a stored password.
 *   - back-off after 5 consecutive bad signatures: 30 s × 2^(n−5), max 1 h
 * The device-setup page uses it only behind ?mock_device=1; tests use it directly.
 *
 * Options: provisioningPublicKey (null → not provisioned), counterfeit (holds a
 * different identity key from the one registered for its serial), networks
 * (initial stored list of {ssid,password}), now (clock, for tests).
 */

import {
  b64u, randomBytes, helloMessage, payloadHash, setWifiMessage, decryptWifi,
  OP_SET_WIFI, MAX_WIFI_NETWORKS, PROTOCOL,
} from "./provisioning.js";

const SERIAL = "0123d7acbc349f9e";
const DEVICE_ID = "mock-device-01";
const CHALLENGE_TTL_MS = 60000;

async function identityKeys() {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  delete jwk.key_ops; delete jwk.alg;
  const ecdh = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { sign: kp.privateKey, ecdh, pub: b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey)) };
}

const bytes = (s) => new TextEncoder().encode(s).length;

/** Firmware validation + `keep` resolution. Returns the new list or null (bad_payload). */
function resolveNetworks(entries, stored) {
  if (!Array.isArray(entries) || entries.length > MAX_WIFI_NETWORKS) return null;
  const seen = new Set();
  const next = [];
  for (const e of entries) {
    if (!e || typeof e.ssid !== "string" || bytes(e.ssid) < 1 || bytes(e.ssid) > 32 || seen.has(e.ssid)) return null;
    seen.add(e.ssid);
    if (e.keep === true) {
      const old = stored.find((n) => n.ssid === e.ssid);
      if (!old) return null;
      next.push({ ssid: e.ssid, password: old.password });
    } else {
      if (typeof e.password !== "string" || bytes(e.password) < 8 || bytes(e.password) > 63) return null;
      next.push({ ssid: e.ssid, password: e.password });
    }
  }
  return next;
}

export async function createMockDevice({ provisioningPublicKey, counterfeit = false, networks = [], now = () => Date.now() }) {
  const genuine = await identityKeys();
  const own = counterfeit ? await identityKeys() : genuine;     // what this device actually holds
  const provKey = provisioningPublicKey
    ? await crypto.subtle.importKey("raw", b64u.dec(provisioningPublicKey), { name: "Ed25519" }, false, ["verify"])
    : null;

  const state = {
    received: [],          // message types, in order (tests check nothing sensitive was sent)
    securityLog: [],
    networks: networks.map((n) => ({ ...n })),
    challenge: null,       // { value, at } — the one outstanding challenge
    failures: 0,
    lockedUntil: 0,
  };
  const fail = (error) => ({ type: "result", ok: false, error });

  async function request(msg) {
    state.received.push(msg && msg.type);
    switch (msg && msg.type) {
      case "hello": {
        if (msg.protocol !== PROTOCOL) return fail("unsupported_protocol");
        const challenge = b64u.dec(msg.challenge);
        const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, own.sign,
          helloMessage(challenge, DEVICE_ID));
        return {
          type: "hello", device_id: DEVICE_ID, serial: SERIAL,
          identity_pub: own.pub, signature: b64u.enc(sig),
          visible_networks: ["AprilGate-Lab", "Warehouse-North", "Guest"],
          configured_networks: state.networks.map((n) => n.ssid),
        };
      }
      case "get_challenge": {
        state.challenge = { value: b64u.enc(randomBytes(32)), at: now() };
        return { type: "challenge", challenge: state.challenge.value };
      }
      case OP_SET_WIFI: {
        if (now() < state.lockedUntil) return fail("rate_limited");
        if (!provKey) return fail("not_provisioned");
        const outstanding = state.challenge;
        state.challenge = null;                           // consumed, whatever happens next
        if (!outstanding || now() - outstanding.at > CHALLENGE_TTL_MS || msg.challenge !== outstanding.value) {
          return fail("challenge_used");
        }
        const challenge = b64u.dec(outstanding.value);
        let ok = false;
        try {
          ok = await crypto.subtle.verify({ name: "Ed25519" }, provKey, b64u.dec(msg.signature),
            setWifiMessage(challenge, DEVICE_ID, await payloadHash(msg.payload)));
        } catch { ok = false; }
        if (!ok) {
          state.failures++;
          if (state.failures >= 5) state.lockedUntil = now() + Math.min(30000 * 2 ** (state.failures - 5), 3600000);
          return fail("bad_signature");
        }
        state.failures = 0;
        let entries;
        try { entries = await decryptWifi(msg.payload, own.ecdh, challenge, DEVICE_ID); }
        catch { return fail("bad_payload"); }
        const next = resolveNetworks(entries, state.networks);
        if (!next) return fail("bad_payload");            // nothing changes
        state.networks = next;                            // replaced in one step
        return { type: "result", ok: true, ssids: next.map((n) => n.ssid) };
      }
      default:
        state.securityLog.push({ op: msg && msg.type, at: now() });
        return fail("unsupported_operation");
    }
  }

  return {
    transport: { request },
    // The registry knows the GENUINE key for this serial, whatever the device holds.
    registry: async (serial) => (serial === SERIAL ? genuine.pub : null),
    name: "AG-" + SERIAL.slice(-4).toUpperCase(),
    disconnect() {},
    state,
  };
}
