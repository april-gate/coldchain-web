# coldchain-web

Public website and operator interfaces for [April Gate](https://aprilgate.tech) — tamper-evident cold chain verification on Solana.

This repository contains the user-facing surface: marketing site, operator dashboard, and shipment verification portal. The on-chain programs live in [coldchain-programs](https://github.com/april-gate/coldchain-programs); the ZK consensus engine lives in [coldchain-core](https://github.com/april-gate/coldchain-core).

## Status

**Hackathon MVP.** Currently static HTML for the public marketing surface. Interactive functionality is being built incrementally:

- [x] Public site (static)
- [ ] Device registration via Phantom wallet (in progress)
- [ ] Shipment creation and assignment dashboard
- [ ] Public shipment verification portal (lookup by program account address)
- [ ] Proof submission interface

## Architecture

The website is a thin client over the on-chain program. Every interactive flow:

1. Connects to the user's Solana wallet (Phantom)
2. Derives the relevant PDA client-side using the same seed structure as the on-chain program
3. Calls the corresponding instruction on `device_registry` (program ID `APRu6WGxe1NC4X2FrcLpujRRtqLNfMTSt6fYp5wQZVtP`)
4. Surfaces the resulting transaction signature and account address as Solscan links

No off-chain database. The on-chain program is the source of truth; the website is just a UI on top of `getAccountInfo` and `getProgramAccounts`.

## Quick start

For the static site, no build step required. Open `index.html` directly:

```bash
open index.html
```

For local development with a live server (recommended once interactive features land):

```bash
npx serve .
# or any other static server: python -m http.server, etc.
```

## Configuration

Interactive flows target Solana devnet:

- **RPC endpoint:** `https://api.devnet.solana.com`
- **Program:** `APRu6WGxe1NC4X2FrcLpujRRtqLNfMTSt6fYp5wQZVtP`

Users need a Phantom wallet with devnet SOL. Devnet airdrop: https://faucet.solana.com

## Deployment types (Operator Portal)

`/operator/new-shipment` creates one of two deployment types, chosen by tab:

- **Shipment**: a finite trip, closed at delivery. Has an estimated duration, origin/destination and optional FSMA 204 traceability fields.
- **Long term monitoring**: an open-ended stationary or mobile monitor. Has a deployment location and mobility; the GPS policy is derived from mobility.

Both have a reading interval (5/15/30/60 min) and a blockchain proof cadence. One `shipments` table holds both (`type` column, `schema/shipments_v3.sql`); on-chain, a monitor is a long-running shipment.

**Anchored config vs. private provisioning.** The config document (`public/shared/shipment-config.js`, v3.0) is hashed and anchored at Create and is never edited afterwards. Private provisioning (operator name/email/phone) is a separate record in `deployment_private`: never in the config, its hash, the chain or any API response. WiFi credentials are never sent to the server or stored anywhere: they go only to the device itself (the WiFi fields stay grayed out until device discovery exists).

**WiFi on monitors (V3).** A monitor's committed config (v3.1) includes the org's *provisioning public key*, generated in the browser on the create form; the private key goes in the company password manager and never reaches April Gate. On site, `/operator/device-setup?id=<monitor>` finds the device over Bluetooth, checks it is genuine, and sends WiFi straight to it, signed with the provisioning key (protocol `ag-prov/1`, `public/shared/provisioning.js`). The device accepts only `set_wifi`. Until the firmware supports it, Discover runs only with `?mock_device=1` against a mock device. Both key pages run under a strict CSP (`public/_headers`) with SRI on every script; after editing those scripts run `node scripts/sri.mjs`.

Config versions v1.0, v2.0, v3.0 and v3.1 all stay verifiable; validation rules for both types live in `public/shared/deployment-options.js` and are enforced server-side in `functions/api/shipments/create.js`.

## Operator sign-in (WorkOS AuthKit)

The operator portal (`/operator/*`) and every API route that reads or changes
deployment data require a WorkOS session. Public: the marketing pages,
`/verify`, `/api/ingest` (devices, `X-Ingest-Key`), `/api/chain/history`,
`/api/monitoring` (first/last reading time only), `/api/devices/identity`.
Code: `functions/auth/*` (login, callback, logout, switch),
`functions/api/_middleware.js` and `functions/operator/_middleware.js`
(default deny), `server/auth/*`, organization-scoped queries in
`server/org-data.js`. WorkOS is called over REST (no SDK).

### WorkOS dashboard (staging first; production after the move to aprilgate.tech)
1. **Authentication:** AuthKit with **Google** and **email + password**. **Sign-up off**: users join by invitation only.
2. **MFA:** environment-wide "Required" can't exempt one user. Use **organization policies** instead: require MFA on **ARC** and **Space Shack**; leave **April Gate Demo** without it (shared read-only login). Staff are asked for MFA when they enter a pilot organization.
3. **Redirects** (staging): Redirect URI `http://localhost:8788/auth/callback`, sign-in URL `http://localhost:8788/auth/login`, sign-out redirect `http://localhost:8788/`. Production: the same paths on `https://aprilgate.tech`.
4. **Roles:** `admin`, `operator`, `viewer`, `staff`.
5. **Organizations:** April Gate Demo (shared `viewer` login), ARC, Space Shack. Staff (Irina, Nina) are members of all three with role `staff`.

### Secrets
`WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, `WORKOS_REDIRECT_URI`, `WORKOS_COOKIE_PASSWORD` (32+ random characters, e.g. `openssl rand -base64 32`).
Locally in `.dev.vars` (gitignored); in production with `npx wrangler pages secret put <NAME> --project-name aprilgate`.
Only the client ID ever reaches the browser (in the sign-in redirect).

### Database
```bash
npx wrangler d1 execute aprilgate-waitlist --file=./schema/auth_orgs.sql --local      # once; --remote for production
node scripts/migrate-orgs.mjs --demo org_… --arc org_… --spaceshack org_…          # idempotent; --remote for production
```
`migrate-orgs.mjs` creates the three organizations (IDs from the WorkOS dashboard) and moves every existing shipment into April Gate Demo.

### Roles
| Role | Can |
|---|---|
| `viewer` | read |
| `operator` | viewer + create deployments, device setup |
| `admin` | operator + alert contacts, invitations |
| `staff` | read; in every organization, create test deployments (choosing devnet or mainnet) and set up devices; every page view and action audited |
`admin` and `operator` never choose the network: their deployments go to the organization's default network (mainnet). In April Gate Demo only staff write; the shared demo login (and any other role there) is read-only. All checks run on the server.

### Tests
`npm test` (unit) and `npm run test:auth-e2e` (the whole flow against a mock WorkOS and a throwaway local database; `E2E_SCREENSHOTS=<dir>` also saves the portal as each role sees it).

## Related repositories

- [april-gate/coldchain-programs](https://github.com/april-gate/coldchain-programs) — Solana on-chain programs
- [april-gate/coldchain-core](https://github.com/april-gate/coldchain-core) — ZK consensus proof engine

## License

Apache 2.0

---

Built for the [Solana Frontier Hackathon](https://colosseum.com/frontier) — Colosseum, May 2026.
