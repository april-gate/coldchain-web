/**
 * April Gate — V3 WiFi provisioning: key handling, the ag-prov/1 handshake
 * against the mock device, and config v3.1.
 *
 * Run:  npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  generateProvisioningKey, loadProvisioningKey, keyFingerprint, containsPrivateKey,
  discoverDevice, sendWifi, NotGenuineError, DeviceError, validateNetworks, b64u,
} from "../public/shared/provisioning.js";
import { createMockDevice } from "../public/shared/provisioning-mock.js";
import { canonicalConfigString, configCommitmentHex, CONFIG_VERSION_FOR } from "../public/shared/shipment-config.js";

const NETS = [{ ssid: "AprilGate-Lab", password: "correct horse battery" }, { ssid: "Guest", password: "guestpass1" }];

async function setup(opts = {}) {
  const key = await generateProvisioningKey();
  const mock = await createMockDevice({ provisioningPublicKey: key.publicKey, ...opts });
  const loaded = await loadProvisioningKey(key.privateKeyText);
  return { key, mock, loaded };
}

// ── Key generation and loading ──

test("generated key: private text round-trips to the same public key and fingerprint", async () => {
  const key = await generateProvisioningKey();
  assert.match(key.privateKeyText, /^AGPK1-[A-Za-z0-9_-]{43}$/);
  assert.equal(b64u.dec(key.publicKey).length, 32);
  assert.equal(key.fingerprint,
    createHash("sha256").update(Buffer.from(b64u.dec(key.publicKey))).digest("hex"));
  const loaded = await loadProvisioningKey("Saved in 1Password:\n" + key.privateKeyText + "\n");
  assert.equal(loaded.publicKey, key.publicKey);
  assert.equal(loaded.fingerprint, key.fingerprint);
  assert.equal(loaded.signingKey.extractable, false, "the loaded signing key cannot be exported");
});

test("only the public key is in the generated result's public fields", async () => {
  const key = await generateProvisioningKey();
  assert.equal(containsPrivateKey(key.publicKey), false);
  assert.equal(containsPrivateKey(key.fingerprint), false);
  assert.ok(containsPrivateKey(JSON.stringify({ provisioning_key: key.privateKeyText })));
});

test("garbage is not accepted as a provisioning key", async () => {
  await assert.rejects(loadProvisioningKey("hello"), /AGPK1-/);
  await assert.rejects(loadProvisioningKey("AGPK1-tooshort"), /AGPK1-/);
});

// ── Handshake against the mock device ──

test("genuine device: discover, send WiFi, device stores it and reports SSIDs only", async () => {
  const { mock, loaded } = await setup();
  const device = await discoverDevice(mock.transport, mock.registry);
  assert.equal(device.serial, "0123d7acbc349f9e");
  assert.ok(device.visible_networks.includes("AprilGate-Lab"));
  const res = await sendWifi(mock.transport, device, loaded.signingKey, NETS);
  assert.deepEqual(res.ssids, ["AprilGate-Lab", "Guest"]);
  assert.deepEqual(mock.state.networks, NETS);
});

test("fake device (wrong identity key) is rejected before any WiFi data is sent", async () => {
  const { mock } = await setup({ counterfeit: true });
  await assert.rejects(discoverDevice(mock.transport, mock.registry), NotGenuineError);
  assert.deepEqual(mock.state.received, ["hello"], "nothing after hello was sent");
});

test("device claiming the registered key but signing with another key is rejected", async () => {
  const { mock } = await setup({ counterfeit: true });
  const lying = { request: async (m) => {
    const r = await mock.transport.request(m);
    if (m.type === "hello") r.identity_pub = await mock.registry(r.serial);   // claim the genuine key
    return r;
  } };
  await assert.rejects(discoverDevice(lying, mock.registry), NotGenuineError);
});

test("unknown serial is rejected", async () => {
  const { mock } = await setup();
  await assert.rejects(discoverDevice(mock.transport, async () => null), NotGenuineError);
});

test("wrong provisioning key is rejected by the device", async () => {
  const { mock } = await setup();
  const other = await loadProvisioningKey((await generateProvisioningKey()).privateKeyText);
  const device = await discoverDevice(mock.transport, mock.registry);
  await assert.rejects(sendWifi(mock.transport, device, other.signingKey, NETS),
    (e) => e instanceof DeviceError && e.code === "bad_signature");
  assert.deepEqual(mock.state.networks, []);
});

test("a replayed signature is rejected", async () => {
  const { mock, loaded } = await setup();
  const device = await discoverDevice(mock.transport, mock.registry);
  let captured;
  const spy = { request: async (m) => { if (m.type === "set_wifi") captured = m; return mock.transport.request(m); } };
  await sendWifi(spy, device, loaded.signingKey, NETS);
  const again = await mock.transport.request(captured);
  assert.equal(again.ok, false);
  assert.equal(again.error, "challenge_used");
  // Even with a fresh challenge outstanding, the old signature doesn't fit it.
  await mock.transport.request({ type: "get_challenge" });
  const replay2 = await mock.transport.request(captured);
  assert.equal(replay2.ok, false);
});

test("a signature authorizes exactly its payload", async () => {
  const { mock, loaded } = await setup();
  const device = await discoverDevice(mock.transport, mock.registry);
  const tamper = { request: async (m) => {
    if (m.type === "set_wifi") m = { ...m, payload: { ...m.payload, iv: b64u.enc(new Uint8Array(12)) } };
    return mock.transport.request(m);
  } };
  await assert.rejects(sendWifi(tamper, device, loaded.signingKey, NETS),
    (e) => e instanceof DeviceError && e.code === "bad_signature");
});

test("the device accepts only set_wifi; anything else is refused and security-logged", async () => {
  const { mock } = await setup();
  for (const op of ["set_config", "update_firmware", "export_key"]) {
    const r = await mock.transport.request({ type: op });
    assert.equal(r.error, "unsupported_operation");
  }
  assert.equal(mock.state.securityLog.length, 3);
});

test("the device backs off after 5 failed signature attempts", async () => {
  let t = 1_000_000;
  const { mock, loaded } = await setup({ now: () => t });
  const other = await loadProvisioningKey((await generateProvisioningKey()).privateKeyText);
  const device = await discoverDevice(mock.transport, mock.registry);
  for (let i = 0; i < 5; i++) {
    await assert.rejects(sendWifi(mock.transport, device, other.signingKey, NETS), /provisioning key/);
  }
  await assert.rejects(sendWifi(mock.transport, device, loaded.signingKey, NETS),
    (e) => e.code === "rate_limited", "even the right key waits during back-off");
  t += 31_000;
  assert.ok(await sendWifi(mock.transport, device, loaded.signingKey, NETS));
});

test("WiFi travels encrypted: no SSID or password appears in any message", async () => {
  const { mock, loaded } = await setup();
  const sent = [];
  const spy = { request: async (m) => { sent.push(JSON.stringify(m)); return mock.transport.request(m); } };
  const device = await discoverDevice(spy, mock.registry);
  await sendWifi(spy, device, loaded.signingKey, NETS);
  for (const s of sent) {
    for (const n of NETS) { assert.ok(!s.includes(n.ssid) && !s.includes(n.password), s); }
    assert.ok(!containsPrivateKey(s));
  }
});

test("network validation: ≤ 4, SSID required, WPA2-length passwords", () => {
  assert.equal(validateNetworks([{ ssid: "a", password: "short" }]).ok, false);
  assert.equal(validateNetworks([{ password: "longenough" }]).ok, false);
  assert.equal(validateNetworks(Array.from({ length: 5 }, (_, i) => ({ ssid: "n" + i, password: "longenough" }))).ok, false);
  assert.deepEqual(validateNetworks([{ ssid: "", password: "" }]).networks, []);
});

// ── Config v3.1 (monitors with a provisioning key) ──

const V31 = {
  version: "v3.1", type: "long_term_monitoring", shipment_id: "EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",
  name: "NE cold room", tier: "Essential", temp_c_min: -25, temp_c_max: -15, num_devices: 1,
  reading_interval_min: 5, anchor_cadence: "daily", deployment_location: "Chicago warehouse",
  mobility: "travels", gps_policy: "always_on",
  provisioning_key: "A".repeat(43), notes: "",
};
const V31_STRING =
  '{"version":"v3.1","type":"long_term_monitoring","shipment_id":"EbSKKfH6qWe5ZzFpPys4cj9qyEoAb3jkxze5R7rbUvmq",' +
  '"name":"NE cold room","tier":"Essential","temp_c_min":-25,"temp_c_max":-15,"num_devices":1,' +
  '"reading_interval_min":5,"anchor_cadence":"daily","deployment_location":"Chicago warehouse",' +
  '"mobility":"travels","gps_policy":"always_on","provisioning_key":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",' +
  '"notes":""}';

test("v3.1 monitor canonicalizes to the pinned string; the key is committed, a fingerprint is not", async () => {
  assert.equal(canonicalConfigString(V31), V31_STRING);
  assert.equal(await configCommitmentHex(V31),
    createHash("sha256").update(V31_STRING, "utf8").digest("hex"));
  assert.notEqual(await configCommitmentHex({ ...V31, provisioning_key: "B".repeat(43) }), await configCommitmentHex(V31));
  assert.equal(canonicalConfigString({ ...V31, provisioning_key_fingerprint: "ab".repeat(32) }), V31_STRING,
    "a fingerprint is derived for display, never committed");
});

test("v3.1 is monitors only (new deployments are v3.2)", () => {
  assert.equal(CONFIG_VERSION_FOR.shipment, "v3.2");
  assert.equal(CONFIG_VERSION_FOR.long_term_monitoring, "v3.2");
  assert.throws(() => canonicalConfigString({ ...V31, type: "shipment" }), /type/);
  const missing = { ...V31 }; delete missing.provisioning_key;
  assert.throws(() => canonicalConfigString(missing), /provisioning_key/);
});

test("no SSID or password can enter the hashed config", async () => {
  const withWifi = { ...V31, wifi: NETS, ssid: "AprilGate-Lab", password: "correct horse battery", networks: NETS };
  const s = canonicalConfigString(withWifi);
  assert.equal(s, V31_STRING);
  for (const n of NETS) assert.ok(!s.includes(n.ssid) && !s.includes(n.password));
});

test("fingerprint helper matches sha256 of the raw key", async () => {
  const pub = b64u.enc(new Uint8Array(32).fill(7));
  assert.equal(await keyFingerprint(pub),
    createHash("sha256").update(Buffer.alloc(32, 7)).digest("hex"));
});

test("extractProvisioningKey pulls only the key out of a saved file, old or new format", async () => {
  const { generateProvisioningKey, extractProvisioningKey } = await import("../public/shared/provisioning.js");
  const k = await generateProvisioningKey();
  const oldFile = "April Gate provisioning key (private). Keep it in your company password manager.\n" +
    "Fingerprint: " + k.fingerprint + "\n\n" + k.privateKeyText + "\n";
  assert.equal(extractProvisioningKey(oldFile), k.privateKeyText);
  assert.equal(extractProvisioningKey(k.privateKeyText + "\n"), k.privateKeyText);
  assert.equal(extractProvisioningKey(oldFile.replace(/\n/g, "")), k.privateKeyText);
  assert.equal(extractProvisioningKey("no key here"), null);
});
