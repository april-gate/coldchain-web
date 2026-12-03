/**
 * April Gate — MOCK monitor device speaking ag-prov/1 (see provisioning.js).
 *
 * Stand-in for the firmware until it supports the Bluetooth handshake. The
 * device-setup page uses it only behind the ?mock_device=1 flag; tests use it
 * directly. It behaves like the firmware spec (Part B2/B3):
 *   - proves itself with its identity key (P-256) over the portal's challenge
 *   - issues single-use challenges
 *   - accepts exactly one operation, set_wifi, signed by the provisioning key
 *     from its committed config; anything else is refused and security-logged
 *   - backs off after 5 failed signature attempts
 *   - keeps ≤ 4 networks in memory and reports only their SSIDs
 *
 * `counterfeit: true` simulates a fake device: it holds a different identity
 * key from the one registered for its serial.
 */

import {
  b64u, randomBytes, helloMessage, payloadHash, setWifiMessage, decryptWifi,
  OP_SET_WIFI, MAX_WIFI_NETWORKS,
} from "./provisioning.js";

const SERIAL = "MOCK-0123456789";
const DEVICE_ID = "mock-device-01";

async function identityKeys() {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  delete jwk.key_ops; delete jwk.alg;
  const ecdh = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { sign: kp.privateKey, ecdh, pub: b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey)) };
}

export async function createMockDevice({ provisioningPublicKey, counterfeit = false, now = () => Date.now() }) {
  const genuine = await identityKeys();
  const own = counterfeit ? await identityKeys() : genuine;     // what this device actually holds
  const provKey = await crypto.subtle.importKey("raw", b64u.dec(provisioningPublicKey),
    { name: "Ed25519" }, false, ["verify"]);

  const state = {
    received: [],          // message types, in order (tests check nothing sensitive was sent)
    securityLog: [],
    networks: [],
    challenge: null,       // the one outstanding challenge, or null
    failures: 0,
    lockedUntil: 0,
  };
  const fail = (error) => ({ type: "result", ok: false, error });

  async function request(msg) {
    state.received.push(msg && msg.type);
    switch (msg && msg.type) {
      case "hello": {
        const challenge = b64u.dec(msg.challenge);
        const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, own.sign,
          helloMessage(challenge, DEVICE_ID));
        return {
          type: "hello", device_id: DEVICE_ID, serial: SERIAL,
          identity_pub: own.pub, signature: b64u.enc(sig),
          visible_networks: ["AprilGate-Lab", "Warehouse-North", "Guest"],
        };
      }
      case "get_challenge": {
        state.challenge = b64u.enc(randomBytes(32));
        return { type: "challenge", challenge: state.challenge };
      }
      case OP_SET_WIFI: {
        if (now() < state.lockedUntil) return fail("rate_limited");
        const expected = state.challenge;
        state.challenge = null;                           // single-use, whatever happens next
        if (!expected || msg.challenge !== expected) return fail("challenge_used");
        const challenge = b64u.dec(expected);
        let ok = false;
        try {
          ok = await crypto.subtle.verify({ name: "Ed25519" }, provKey, b64u.dec(msg.signature),
            setWifiMessage(challenge, DEVICE_ID, await payloadHash(msg.payload)));
        } catch { ok = false; }
        if (!ok) {
          state.failures++;
          if (state.failures >= 5) state.lockedUntil = now() + 30000 * 2 ** (state.failures - 5);
          return fail("bad_signature");
        }
        let networks;
        try { networks = await decryptWifi(msg.payload, own.ecdh, challenge, DEVICE_ID); }
        catch { return fail("bad_payload"); }
        if (!Array.isArray(networks) || networks.length > MAX_WIFI_NETWORKS) return fail("bad_payload");
        state.failures = 0;
        state.networks = networks;
        return { type: "result", ok: true, ssids: networks.map((n) => n.ssid) };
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
    state,
  };
}
