// The browser's read-only RPC relay: /api/chain/rpc/<network>.
import { test } from "node:test";
import assert from "node:assert/strict";
import { onRequestPost } from "../functions/api/chain/rpc/[network].js";
import { CURRENT_PROGRAM_ID, LEGACY_PROGRAM_ID } from "../public/shared/solana-programs.js";

const ENV = { DEVNET_URL: "https://devnet.rpc.example/?k=d", MAINNET_URL: "https://mainnet.rpc.example/?k=m" };

async function call(network, body, env = ENV) {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const parsed = JSON.parse(init.body);
    const reqs = Array.isArray(parsed) ? parsed : [parsed];
    sent.push({ url, reqs, batch: Array.isArray(parsed) });
    const out = reqs.map((r) => ({ jsonrpc: "2.0", id: r.id, result: { echo: r.method } }));
    return new Response(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
  };
  try {
    const res = await onRequestPost({
      request: new Request("https://x/api/chain/rpc/" + network, { method: "POST", body: JSON.stringify(body) }),
      env, params: { network },
    });
    return { status: res.status, body: await res.json(), sent };
  } finally { globalThis.fetch = realFetch; }
}

test("relay: mainnet reads go to MAINNET_URL, ids are kept, the key never comes back", async () => {
  const r = await call("mainnet", { jsonrpc: "2.0", id: 7, method: "getAccountInfo", params: ["abc"] });
  assert.equal(r.status, 200);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].url, ENV.MAINNET_URL);
  assert.equal(r.sent[0].batch, false, "one call goes as one call, not a batch");
  assert.deepEqual(r.body, { jsonrpc: "2.0", id: 7, result: { echo: "getAccountInfo" } });
  assert.ok(!JSON.stringify(r.body).includes("k=m"));
});

test("relay: a batch is forwarded in one request and answered in order; devnet uses DEVNET_URL", async () => {
  const r = await call("devnet", [
    { jsonrpc: "2.0", id: "a", method: "getTransaction", params: ["s1"] },
    { jsonrpc: "2.0", id: "b", method: "sendTransaction", params: ["tx"] },
    { jsonrpc: "2.0", id: "c", method: "getTransaction", params: ["s2"] },
  ]);
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].url, ENV.DEVNET_URL);
  assert.equal(r.sent[0].reqs.length, 2, "sendTransaction is not forwarded");
  assert.deepEqual(r.body.map((x) => x.id), ["a", "b", "c"]);
  assert.equal(r.body[1].error.code, -32601);
  assert.equal(r.body[2].result.echo, "getTransaction");
});

test("relay: getProgramAccounts only for the network's programs; legacy on mainnet owns nothing", async () => {
  const legacy = await call("mainnet", { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [LEGACY_PROGRAM_ID, {}] });
  assert.deepEqual(legacy.body.result, []);
  assert.equal(legacy.sent.length, 0);
  const other = await call("devnet", { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: ["11111111111111111111111111111111", {}] });
  assert.equal(other.sent.length, 0);
  const ours = await call("mainnet", { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [CURRENT_PROGRAM_ID, {}] });
  assert.equal(ours.sent.length, 1);
});

test("relay: unknown network 404, unconfigured network 503, oversized batch 400", async () => {
  assert.equal((await call("testnet", { method: "getSlot" })).status, 404);
  const r = await call("mainnet", { method: "getSlot" }, { DEVNET_URL: ENV.DEVNET_URL });
  assert.equal(r.status, 503);
  assert.equal(r.sent.length, 0);
  const big = Array.from({ length: 101 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "getSlot" }));
  assert.equal((await call("mainnet", big)).status, 400);
});
