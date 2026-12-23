# Release: Solana network per shipment

Spec: `CLAUDE_INSTRUCTIONS/Claude_Code_Instructions_Web_Network_Per_Shipment_2026-12-18.md` (§8).
Staging first, on a copy of the live data. Production is not touched until the
staging checklist (§8.3) has passed.

## What changes

- `shipments.blockchain_url` holds `devnet` or `mainnet` (was the public RPC address).
  Triggers (`schema/shipments_network.sql`) refuse any other value and any change.
- `organizations.default_network` (`mainnet` everywhere except April Gate Test).
- `chainFor(shipment, env)` in `public/shared/solana-programs.js` is the only way
  a route reaches a chain. Secrets: `DEVNET_URL`, `MAINNET_URL`,
  `APRILGATE_DEVNET_KEYPAIR`, `APRILGATE_MAINNET_KEYPAIR`.
  `SOLANA_RPC_URL` / `SOLANA_MAINNET_RPC_URL` are no longer read (delete them after release).
- Only `staff` see and may send the Network choice on New Deployment; anyone
  else sending `network` gets 403. Overrides are audited (`network_override`).
- Devnet shipments show "Test network (devnet)" (portal list, record, dashboard, Verify).
- Verify: known shipment → its network; unknown ID → mainnet; no fallback.

## Staging (once)

| | |
|---|---|
| Database | `coldchain-staging` (`69c2a20b-77cc-44bb-92ce-de307402e4c8`), bound to the Pages **preview** environment in `wrangler.toml` |
| Deployment | `npx wrangler pages deploy public --project-name aprilgate --branch=staging` (preview environment) |
| Address | `https://staging.aprilgate.pages.dev`, the `staging` branch alias. No custom domain: aprilgate.tech's DNS isn't on Cloudflare, so one would serve production |
| Private | Cloudflare Access on `*.aprilgate.pages.dev`, Irina's and Nina's emails only |
| Secrets (`--env preview`) | `DEVNET_URL`, `MAINNET_URL` (set), `APRILGATE_DEVNET_KEYPAIR`, `APRILGATE_MAINNET_KEYPAIR`, `INGEST_KEY`, `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, `WORKOS_COOKIE_PASSWORD`, `WORKOS_REDIRECT_URI=https://staging.aprilgate.pages.dev/auth/callback`. Staging has its own fee-payer wallets, `INGEST_KEY`, cookie password and WorkOS API key; `RESEND_API_KEY` is deliberately not set |
| WorkOS | Production environment for both sites; `https://staging.aprilgate.pages.dev/auth/callback` (and sign-in/sign-out addresses) in the application's redirects; create **April Gate Test**, Irina and Nina as `staff` |

## Release steps

1. **Staging**
   ```bash
   scripts/refresh-staging-db.sh                       # or: … prod-snapshot-YYYY-MM-DD.sql
   npm run build                                       # public/assets/aprilgate.js (verifier)
   npx wrangler pages deploy public --project-name aprilgate --branch=staging
   node scripts/migrate-network.mjs --db coldchain-staging --remote --env preview --test org_<April Gate Test>
   ```
2. Irina runs the §8.3 checklist on `https://staging.aprilgate.pages.dev`. Fix, redeploy, repeat.
3. **Before production**: `npx wrangler d1 time-travel info aprilgate-waitlist` (record the
   bookmark here) and a fresh `wrangler d1 export … --output=prod-snapshot-….sql`.
4. **Production**, back to back in a quiet hour (code first; until the migration
   runs, rows still holding the old address show "unknown network"):
   ```bash
   node scripts/migrate-network.mjs --db aprilgate-waitlist --remote --report-only
   npx wrangler pages deploy public --project-name aprilgate --branch=main   # from the repo root, same commit
   node scripts/migrate-network.mjs --db aprilgate-waitlist --remote --test org_<April Gate Test>
   ```
5. Irina repeats the demo-account check on the live site.
6. **Rollback**: redeploy the previous deployment (dashboard → Deployments → Rollback),
   then `npx wrangler d1 time-travel restore aprilgate-waitlist --bookmark=<bookmark>`.

## Release notes

- Staging distinct values (2026-12-22, copy of the 2026-12-22 export): `https://api.devnet.solana.com` × 41.
- Production bookmark (2026-12-23 06:30 UTC, before deploy + migration): `0000079c-00000000-0000514a-2ee306237cf5aa3b774124909db185ea`; snapshot `prod-snapshot-2026-12-23.sql` (local, not committed). Production distinct values: `https://api.devnet.solana.com` × 42 → `devnet` × 42; organizations April Gate Demo and Space Shack → mainnet, April Gate Test (id 3) → devnet; 42/42 configs and commitments unchanged.
