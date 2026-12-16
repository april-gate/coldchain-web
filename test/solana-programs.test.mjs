import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import {
  CURRENT_PROGRAM_ID, LEGACY_PROGRAM_ID, CREATE_SHIPMENT_DISCRIMINATOR, MAX_DEVICES,
  createShipmentData, programIdOf,
} from "../public/shared/solana-programs.js";

test("create_shipment discriminator is sha256('global:create_shipment')[0..8]", () => {
  const d = createHash("sha256").update("global:create_shipment").digest().subarray(0, 8);
  assert.deepEqual([...CREATE_SHIPMENT_DISCRIMINATOR], [...d]);
});

test("createShipmentData: discriminator ‖ nonce ‖ commitment ‖ u8 count", () => {
  const nonce = new Uint8Array(32).fill(1), c = new Uint8Array(32).fill(2);
  const d = createShipmentData(nonce, c, 5);
  assert.equal(d.length, 73);
  assert.deepEqual([...d.subarray(0, 8)], [...CREATE_SHIPMENT_DISCRIMINATOR]);
  assert.deepEqual([...d.subarray(8, 40)], [...nonce]);
  assert.deepEqual([...d.subarray(40, 72)], [...c]);
  assert.equal(d[72], 5);
  assert.throws(() => createShipmentData(nonce, c, 0));
  assert.throws(() => createShipmentData(nonce, c, MAX_DEVICES + 1));
});

test("rows without a program_id are on the legacy program", () => {
  assert.equal(programIdOf({}), LEGACY_PROGRAM_ID);
  assert.equal(programIdOf({ program_id: CURRENT_PROGRAM_ID }), CURRENT_PROGRAM_ID);
});

// Cross-check against the programs repo's published IDL when it's checked out alongside.
const IDL = new URL("../../coldchain-programs/idl/device_registry.json", import.meta.url);
test("matches the published IDL (address, args, MAX_DEVICES)", { skip: !existsSync(IDL) }, () => {
  const idl = JSON.parse(readFileSync(IDL, "utf8"));
  assert.equal(idl.address, CURRENT_PROGRAM_ID);
  const ix = idl.instructions.find((i) => i.name === "create_shipment");
  assert.deepEqual(ix.discriminator, [...CREATE_SHIPMENT_DISCRIMINATOR]);
  assert.deepEqual(ix.args.map((a) => [a.name, a.type]),
    [["nonce", { array: ["u8", 32] }], ["manifest_commitment", { array: ["u8", 32] }], ["expected_device_count", "u8"]]);
  assert.deepEqual(ix.accounts.map((a) => a.name), ["shipment", "authority", "system_program"]);
  const max = (idl.constants || []).find((k) => k.name === "MAX_DEVICES");
  if (max) assert.equal(Number(max.value), MAX_DEVICES);
});

test("rows without a blockchain_url are on Solana devnet; new shipments name their chain", async () => {
  const { blockchainUrlOf, SOLANA_DEVNET, CREATE_BLOCKCHAIN_URL } = await import("../public/shared/solana-programs.js");
  assert.equal(blockchainUrlOf({}), SOLANA_DEVNET);
  assert.equal(blockchainUrlOf({ blockchain_url: "https://api.mainnet-beta.solana.com" }), "https://api.mainnet-beta.solana.com");
  assert.match(CREATE_BLOCKCHAIN_URL, /^https:\/\/api\.(devnet|mainnet-beta)\.solana\.com$/);
});
