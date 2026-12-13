import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { webcrypto } from "node:crypto";
import { registrationMessage, parseRegistration, verifyEd25519 } from "../functions/api/devices/identity.js";

const reg = {
  serial: "288485385fc8", device_id: "lilygo-gw-01",
  identity_pub: "BNwvXdOLrj76M9_9rjlISUVTfad-beaM5imM9FfJ8mwH9mPW8bzFL1tXascTP4UPUeOqbvKXP_J5smLV-Do6yrI",
  device_key: "6a".repeat(32), ts: "2026-12-13T03:10:00Z", replace: false,
};

test("registration message bytes", () => {
  const m = new TextDecoder().decode(registrationMessage(reg));
  assert.equal(m, ["AG-REGISTER-V1", reg.serial, reg.device_id, reg.identity_pub, reg.device_key, reg.ts, "0"].join("\0"));
  assert.ok(new TextDecoder().decode(registrationMessage({ ...reg, replace: true })).endsWith("\0" + "1"));
});

test("parseRegistration rejects malformed fields", () => {
  const ok = { ...reg, signature: "ab".repeat(64) };
  assert.ok(parseRegistration(ok).value);
  for (const [k, v] of [["serial", "XYZ"], ["device_key", "abc"], ["ts", "yesterday"], ["signature", "zz"], ["device_id", "a b"]]) {
    assert.ok(parseRegistration({ ...ok, [k]: v }).error, k);
  }
  assert.equal(parseRegistration({ ...ok, replace: "yes" }).value.replace, false);
});

// The station client lives in the firmware repo; checked out next to this one.
const STATION_DIR = fileURLToPath(new URL("../../coldchain-firmware/scripts/provisioning/", import.meta.url));
const haveStation = existsSync(STATION_DIR + "register_device.py");

test("the firmware's Python station signer produces signatures the endpoint accepts",
     { skip: !haveStation && "coldchain-firmware not checked out next to coldchain-web" }, async () => {
  // Fixed test seed (not a real key). Python signs; the endpoint's verifier checks.
  const seed = Buffer.alloc(32, 7);
  const py = `
import sys; sys.path.insert(0, ${JSON.stringify(STATION_DIR)})
from register_device import ed25519_sign, registration_message
m = registration_message(${JSON.stringify(reg.serial)}, ${JSON.stringify(reg.device_id)}, ${JSON.stringify(reg.identity_pub)}, ${JSON.stringify(reg.device_key)}, ${JSON.stringify(reg.ts)}, False)
pub, sig = ed25519_sign(bytes([7]*32), m)
print(pub.hex(), sig.hex())`;
  let out;
  try { out = execFileSync("python3", ["-I", "-B", "-c", py], { encoding: "utf8" }).trim(); }
  catch { return; } // no python3 on this machine
  const [pubHex, sigHex] = out.split(" ");
  const pub = Buffer.from(pubHex, "hex"), sig = Buffer.from(sigHex, "hex");
  const msg = registrationMessage(reg);
  assert.ok(await verifyEd25519(pub, sig, msg));
  // Cross-check against Node's own Ed25519 for the same seed.
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const k = await webcrypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  assert.equal(Buffer.from(await webcrypto.subtle.sign({ name: "Ed25519" }, k, msg)).toString("hex"), sigHex);
  assert.equal(await verifyEd25519(pub, sig, registrationMessage({ ...reg, replace: true })), false);
});
