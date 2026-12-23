# Operator Portal — setup (maintainer)

The Operator Portal signs a real Solana `create_shipment` transaction on the
shipment's network (**mainnet**, or **devnet** for April Gate's own testing)
using that network's **custodial wallet** and stores human-readable metadata in **D1**.

Each shipment's network is stored once in `shipments.blockchain_url` (`devnet` or
`mainnet`, despite the column's name) and mapped in code by `chainFor()` in
`public/shared/solana-programs.js`: RPC secret, fee payer, program, Explorer links.
New shipments go to the organization's `default_network`; only `staff` can choose
another. Migration: `scripts/migrate-network.mjs` (staging first, see
`docs/RELEASE_NETWORK_PER_SHIPMENT.md`).

Stack: Cloudflare Pages (static HTML) + Pages Functions (the "Worker routes") + D1.
No auth, no framework — the "Sign In" button is intentionally disabled.

## Cloudflare secrets (never commit these)

```bash
# 1. Custodial devnet keypair (ALREADY DONE by the maintainer)
solana-keygen new -o /tmp/aprilgate-devnet.json --no-bip39-passphrase
solana airdrop 5 <pubkey> --url devnet          # repeat until ~10 SOL
cat /tmp/aprilgate-devnet.json | npx wrangler pages secret put APRILGATE_DEVNET_KEYPAIR --project-name aprilgate

#    Mainnet fee payer, same way (funded with real SOL; never used for devnet):
cat /tmp/aprilgate-mainnet.json | npx wrangler pages secret put APRILGATE_MAINNET_KEYPAIR --project-name aprilgate

# 2. One RPC per network  ← REQUIRED. Public RPCs BLOCK Cloudflare's edge IPs,
#    so a network without its secret answers a clear "not configured" error
#    (the other network keeps working). From Helius / QuickNode / Alchemy:
npx wrangler pages secret put DEVNET_URL  --project-name aprilgate   # https://devnet.helius-rpc.com/?api-key=...
npx wrangler pages secret put MAINNET_URL --project-name aprilgate   # https://mainnet.helius-rpc.com/?api-key=...
#    Same for the staging deployment: add --env preview.
#    SOLANA_RPC_URL / SOLANA_MAINNET_RPC_URL are no longer read.
#    Use Helius specifically if you want a fast Verify page: /api/chain/history
#    (functions/api/chain/history.js) calls the Helius-only
#    getTransactionsForAddress. With any other provider it returns 502 and the
#    page falls back to public RPC, which rate-limits large shipments.
```

- Never log the keypairs, never expose them via any endpoint. They are read only
  inside `functions/api/shipments/create.js`, through `chainFor()`.
- The custodial wallet is the shipment `authority`/fee-payer (the program's
  `create_shipment` is permissionless — any signer may create a shipment).

## D1 tables

One database `aprilgate-waitlist` (binding `WAITLIST_DB`) holds the operator table:

```bash
npx wrangler d1 execute aprilgate-waitlist --file=./schema/shipments.sql --remote
# local dev:  add --local instead of --remote
```

`wrangler.toml` also sets `compatibility_flags = ["nodejs_compat"]` — required so
`@solana/web3.js` has `Buffer` in the Workers runtime.

## Routes

| Route | File | Purpose |
|-------|------|---------|
| `POST /api/shipments/create` | `functions/api/shipments/create.js` | Sign+send `create_shipment`, store metadata, return `{shipment_id, solscan_url, network}` |
| `GET /api/shipments/list` | `functions/api/shipments/list.js` | Portal list |
| `GET /api/shipments/get?id=` | `functions/api/shipments/get.js` | Detail metadata |
| `/operator/` | `public/operator/index.html` | Landing + list |
| `/operator/new-shipment` | `public/operator/new-shipment.html` | Create form |
| `/operator/shipment/<id>` | `functions/operator/shipment/[id].js` → `shipment.html` | Detail |
| `/verify/<id>` | `functions/verify/[id].js` → `verify.html` | QR-friendly verify (same page as typed input) |

The `/…/<id>` pretty URLs are served by **Pages Functions**, not `_redirects`
rewrites — Pages' clean-URL handling strips the trailing id from a static rewrite.

## On-chain reference

Program `device_registry` = `APRBVwwJJeStD5wShyg4HivneDYj4TCPYKtSFX5F4jez` (devnet).
`create_shipment(nonce:[u8;32], manifest_commitment:[u8;32])`, accounts
`[shipment(PDA), authority(signer), system_program]`, PDA seeds `["shipment", authority, nonce]`.
`manifest_commitment` = `sha256` of the shipment manifest JSON; `nonce` = 32 random bytes.
The instruction is hand-rolled from the IDL discriminator (Anchor client pulls
Node-only APIs the Workers runtime lacks).

## Deploy

```bash
npx wrangler pages deploy public --project-name aprilgate --branch main
```
(This is a Direct-Upload Pages project; a git push does NOT deploy.)
