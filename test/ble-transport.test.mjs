/**
 * April Gate — ag-prov/1 over Bluetooth: firmware known-answer vectors,
 * framing, WiFi update flows (keep / change / remove), new device errors.
 * Vectors: test/fixtures/ag-prov-1-test-vectors.json (identical to the
 * firmware's copy; TEST KEYS ONLY).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  b64u, helloMessage, payloadHash, setWifiMessage, decryptWifi, loadProvisioningKey,
  encodeFrame, FrameAssembler, MAX_CHUNK, validateNetworks, discoverDevice, sendWifi,
  generateProvisioningKey, DeviceError, PRIVATE_KEY_PREFIX,
} from "../public/shared/provisioning.js";
import { createMockDevice } from "../public/shared/provisioning-mock.js";

const V = JSON.parse(readFileSync(new URL("./fixtures/ag-prov-1-test-vectors.json", import.meta.url), "utf8"));
const fromHex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const toHex = (b) => Buffer.from(b).toString("hex");

async function identityEcdhKey() {
  const pub = b64u.dec(V.identity_pub_b64u);           // 0x04 ‖ x ‖ y
  const jwk = { kty: "EC", crv: "P-256", x: b64u.enc(pub.slice(1, 33)), y: b64u.enc(pub.slice(33, 65)),
                d: b64u.enc(fromHex(V.identity_private_d_hex)) };
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

// ── Known-answer vectors (must match the firmware byte for byte) ──

test("KAT: hello message bytes and signature", async () => {
  const ch = b64u.dec(V.hello.challenge_b64u);
  assert.equal(toHex(helloMessage(ch, V.device_id)), V.hello.signed_message_hex);
  const pub = await crypto.subtle.importKey("raw", b64u.dec(V.identity_pub_b64u),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub,
    b64u.dec(V.hello.example_signature_b64u), helloMessage(ch, V.device_id)));
});

test("KAT: provisioning key from the vector seed", async () => {
  const k = await loadProvisioningKey(PRIVATE_KEY_PREFIX + b64u.enc(fromHex(V.provisioning_private_seed_hex)));
  assert.equal(k.publicKey, V.provisioning_public_key_b64u);
});

test("KAT: payload hash, signed set_wifi message and signature", async () => {
  const w = V.set_wifi;
  const hash = await payloadHash(w.payload);
  assert.equal(toHex(hash), w.payload_hash_hex);
  const msg = setWifiMessage(b64u.dec(w.challenge_b64u), V.device_id, hash);
  assert.equal(toHex(msg), w.signed_message_hex);
  const k = await loadProvisioningKey(PRIVATE_KEY_PREFIX + b64u.enc(fromHex(V.provisioning_private_seed_hex)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, k.signingKey, msg));
  assert.equal(b64u.enc(sig), w.signature_b64u, "Ed25519 is deterministic");
  assert.deepEqual(w.request, { type: "set_wifi", challenge: w.challenge_b64u, payload: w.payload, signature: w.signature_b64u });
});

test("KAT: ECDH + HKDF + AES-GCM decrypts the vector payload", async () => {
  const w = V.set_wifi;
  const networks = await decryptWifi(w.payload, await identityEcdhKey(), b64u.dec(w.challenge_b64u), V.device_id);
  assert.deepEqual({ networks }, JSON.parse(w.plaintext_utf8));
});

// ── Framing ──

test("framing: a 1,000-byte message splits into ≤ 180-byte chunks and reassembles", () => {
  const msg = { type: "hello", pad: "x".repeat(1000 - 26) };
  const chunks = encodeFrame(msg);
  assert.ok(chunks.length > 5);
  for (const c of chunks) assert.ok(c.length <= MAX_CHUNK);
  assert.equal((chunks[0][0] << 8) | chunks[0][1], new TextEncoder().encode(JSON.stringify(msg)).length);
  const a = new FrameAssembler();
  let out = [];
  chunks.forEach((c, i) => { out = out.concat(a.push(c, 1000 + i)); });
  assert.deepEqual(out, [msg]);
});

test("framing: a 5 s gap discards a partial frame", () => {
  const a = new FrameAssembler();
  const first = encodeFrame({ type: "hello", pad: "y".repeat(500) });
  a.push(first[0], 1000);                                   // partial
  const next = encodeFrame({ type: "challenge", challenge: "abc" });
  assert.deepEqual(a.push(next[0], 1000 + 5001), [{ type: "challenge", challenge: "abc" }]);
});

test("framing: messages over 4096 bytes are refused", () => {
  assert.throws(() => encodeFrame({ pad: "z".repeat(4100) }), /too large/);
});

// ── Updating WiFi over the device's life ──

async function session(opts = {}) {
  const key = await generateProvisioningKey();
  const mock = await createMockDevice({ provisioningPublicKey: key.publicKey, ...opts });
  const signing = (await loadProvisioningKey(key.privateKeyText)).signingKey;
  const device = await discoverDevice(mock.transport, mock.registry);
  return { mock, signing, device };
}

test("update: keep one, change another's password, add a third — then remove one", async () => {
  const { mock, signing, device } = await session({
    networks: [{ ssid: "A", password: "password-a" }, { ssid: "B", password: "password-b" }],
  });
  assert.deepEqual(device.configured_networks, ["A", "B"]);
  let res = await sendWifi(mock.transport, device, signing, [
    { ssid: "B", keep: true }, { ssid: "A", password: "new-password-a" }, { ssid: "C", password: "password-c" },
  ]);
  assert.deepEqual(res.ssids, ["B", "A", "C"]);
  assert.deepEqual(mock.state.networks, [
    { ssid: "B", password: "password-b" }, { ssid: "A", password: "new-password-a" }, { ssid: "C", password: "password-c" },
  ]);
  const again = await discoverDevice(mock.transport, mock.registry);
  assert.deepEqual(again.configured_networks, ["B", "A", "C"]);
  res = await sendWifi(mock.transport, again, signing, [{ ssid: "B", keep: true }, { ssid: "C", keep: true }]);
  assert.deepEqual(res.ssids, ["B", "C"]);
});

test("update: keep of an unknown SSID → bad_payload and the list is unchanged", async () => {
  const { mock, signing, device } = await session({ networks: [{ ssid: "A", password: "password-a" }] });
  const lying = { ...device, configured_networks: ["A", "Ghost"] };    // bypass the portal's own check
  await assert.rejects(sendWifi(mock.transport, lying, signing, [{ ssid: "Ghost", keep: true }]),
    (e) => e instanceof DeviceError && e.code === "bad_payload");
  assert.deepEqual(mock.state.networks, [{ ssid: "A", password: "password-a" }]);
});

test("validateNetworks: keep must be on the device, no duplicates, ≤ 4", () => {
  assert.equal(validateNetworks([{ ssid: "X", keep: true }], ["A"]).ok, false);
  assert.equal(validateNetworks([{ ssid: "A", keep: true }, { ssid: "A", password: "password1" }], ["A"]).ok, false);
  assert.equal(validateNetworks([{ ssid: "A", keep: true }, ...["B", "C", "D", "E"].map((s) => ({ ssid: s, password: "password1" }))], ["A"]).ok, false);
  assert.deepEqual(validateNetworks([{ ssid: "A", keep: true }], ["A"]).networks, [{ ssid: "A", keep: true }]);
});

test("empty list removes every network", async () => {
  const { mock, signing, device } = await session({ networks: [{ ssid: "A", password: "password-a" }] });
  assert.deepEqual((await sendWifi(mock.transport, device, signing, [])).ssids, []);
  assert.deepEqual(mock.state.networks, []);
});

// ── New device errors ──

test("not provisioned and unsupported protocol map to clear messages", async () => {
  const mock = await createMockDevice({ provisioningPublicKey: null });
  const signing = (await loadProvisioningKey((await generateProvisioningKey()).privateKeyText)).signingKey;
  const device = await discoverDevice(mock.transport, mock.registry);
  await assert.rejects(sendWifi(mock.transport, device, signing, [{ ssid: "A", password: "password-a" }]),
    (e) => e.code === "not_provisioned" && /hasn't been set up/.test(e.message));
  const r = await mock.transport.request({ type: "hello", protocol: "ag-prov/0", challenge: b64u.enc(new Uint8Array(32)) });
  assert.equal(r.error, "unsupported_protocol");
  assert.match(new DeviceError("unsupported_protocol").message, /firmware update/);
});

test("a challenge expires after 60 s", async () => {
  let t = 1_000_000;
  const key = await generateProvisioningKey();
  const mock = await createMockDevice({ provisioningPublicKey: key.publicKey, now: () => t });
  const signing = (await loadProvisioningKey(key.privateKeyText)).signingKey;
  const device = await discoverDevice(mock.transport, mock.registry);
  const slow = { request: async (m) => { if (m.type === "set_wifi") t += 61_000; return mock.transport.request(m); } };
  await assert.rejects(sendWifi(slow, device, signing, [{ ssid: "A", password: "password-a" }]), (e) => e.code === "challenge_used");
});

// ── Device-setup: the config must match the CHAIN, not the database ──
import { verifyCommittedConfig, ConfigMismatchError } from "../public/shared/provisioning.js";
import { canonicalConfigString } from "../public/shared/shipment-config.js";
import { createHash } from "node:crypto";

const MON = {
  version: "v3.1", type: "long_term_monitoring", shipment_id: "MonitorPda111", name: "Lab 3", tier: "Essential",
  temp_c_min: 2, temp_c_max: 8, num_devices: 1, reading_interval_min: 15, anchor_cadence: "daily",
  deployment_location: "Lab", mobility: "stays_put", gps_policy: "at_install_then_on_command",
  provisioning_key: V.provisioning_public_key_b64u, notes: "",
};
const shaHex = (s) => createHash("sha256").update(s, "utf8").digest("hex");

test("device-setup accepts a config that hashes to the on-chain commitment", async () => {
  const canon = canonicalConfigString(MON);
  const doc = await verifyCommittedConfig(canon, shaHex(canon), "MonitorPda111");
  assert.equal(doc.provisioning_key, V.provisioning_public_key_b64u);
});

test("device-setup refuses a tampered database row, even one with a self-consistent fake commitment", async () => {
  const onChain = shaHex(canonicalConfigString(MON));
  const attacker = canonicalConfigString({ ...MON, provisioning_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" });
  // The database (and the canonical route) would agree with itself — the chain doesn't.
  await assert.rejects(verifyCommittedConfig(attacker, onChain, "MonitorPda111"), ConfigMismatchError);
  // Right hash but another deployment's config, or a shipment: refused too.
  const canon = canonicalConfigString(MON);
  await assert.rejects(verifyCommittedConfig(canon, shaHex(canon), "OtherPda"), ConfigMismatchError);
  await assert.rejects(verifyCommittedConfig(canon, null, "MonitorPda111"), ConfigMismatchError);
});
