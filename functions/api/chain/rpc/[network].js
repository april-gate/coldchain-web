/**
 * April Gate — read-only Solana RPC relay for the browser.
 * Cloudflare Pages Function.  Route: POST /api/chain/rpc/devnet | /api/chain/rpc/mainnet
 *
 * Why: Solana's public mainnet RPC answers "Access forbidden" (403) to any
 * request a web page on our origin sends, so the record page, dashboard,
 * device setup and Verify can't read mainnet directly. They post the same
 * JSON-RPC here instead; it goes to the network's own RPC (DEVNET_URL /
 * MAINNET_URL via chainFor). The provider address and its key never leave the
 * server: the browser only ever sees this path.
 *
 * Public (Verify needs it without sign-in), so it is read-only and narrow:
 * only the methods the pages use, getProgramAccounts only for the network's
 * April Gate programs, batches of at most 100. Nothing can be sent or signed.
 */
import { chainForNetwork, isNetwork, ChainConfigError } from "../../../../public/shared/solana-programs.js";

export const READ_METHODS = new Set([
  "getAccountInfo", "getMultipleAccounts", "getProgramAccounts",
  "getSignaturesForAddress", "getTransaction", "getSignatureStatuses",
  "getSlot", "getBlockTime", "getLatestBlockhash", "getHealth",
]);
const MAX_BATCH = 100;
const MAX_BODY = 64 * 1024;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export async function onRequestPost({ request, env, params }) {
  const network = params.network;
  if (!isNetwork(network)) return json(rpcError(null, -32600, "Unknown network."), 404);
  const chain = chainForNetwork(network, env);
  let rpcUrl;
  try { rpcUrl = chain.rpcUrl(); }
  catch (err) {
    if (err instanceof ChainConfigError) return json(rpcError(null, -32603, `${chain.label} is not configured.`), 503);
    throw err;
  }

  const text = await request.text();
  if (text.length > MAX_BODY) return json(rpcError(null, -32600, "Request too large."), 413);
  let body;
  try { body = JSON.parse(text); } catch { return json(rpcError(null, -32700, "Not JSON."), 400); }
  const batch = Array.isArray(body);
  const calls = batch ? body : [body];
  if (!calls.length || calls.length > MAX_BATCH) return json(rpcError(null, -32600, `Send 1–${MAX_BATCH} calls.`), 400);

  // Calls we refuse or answer here; the rest go to the provider in one request.
  const answers = new Array(calls.length);
  const forward = [];
  calls.forEach((c, i) => {
    if (!c || typeof c !== "object" || typeof c.method !== "string") { answers[i] = rpcError(c && c.id, -32600, "Not a JSON-RPC call."); return; }
    if (!READ_METHODS.has(c.method)) { answers[i] = rpcError(c.id, -32601, `${c.method} is not available here.`); return; }
    if (c.method === "getProgramAccounts") {
      const program = Array.isArray(c.params) ? c.params[0] : null;
      // A program this network doesn't have (the legacy one on mainnet) owns nothing.
      if (!chain.programIds.includes(program)) { answers[i] = { jsonrpc: "2.0", id: c.id ?? null, result: [] }; return; }
    }
    forward.push(i);
  });

  if (forward.length) {
    const out = forward.map((i) => ({ jsonrpc: "2.0", id: i, method: calls[i].method, params: calls[i].params ?? [] }));
    let res, reply;
    try {
      res = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(out.length === 1 ? out[0] : out) });
      reply = await res.json();
    } catch (err) {
      console.error(`rpc relay (${network}) failed:`, err && err.message);
      return json(rpcError(batch ? null : calls[0].id, -32603, `Could not reach ${chain.label}.`), 502);
    }
    const list = Array.isArray(reply) ? reply : [reply];
    for (const r of list) {
      const i = r && Number.isInteger(r.id) ? r.id : null;
      if (i === null || !forward.includes(i)) continue;
      answers[i] = { ...r, id: calls[i].id ?? null };
    }
    for (const i of forward) if (!answers[i]) {
      answers[i] = rpcError(calls[i].id, -32603, (list[0] && list[0].error && list[0].error.message) || `No answer from ${chain.label}.`);
    }
  }
  return json(batch ? answers : answers[0]);
}

export function onRequest() {
  return json(rpcError(null, -32600, "POST a JSON-RPC call."), 405);
}
