-- April Gate — operator sign-in (WorkOS): organizations, users, audit log, org scoping.
-- Binding: WAITLIST_DB. Touches: new tables organizations, auth_users, audit_log;
-- adds org_id to shipments, deployment_private, deployment_events.
-- Never touches signups / loi / loi_tokens (waitlist) or readings / device_identity.
--
-- Apply ONCE:  npx wrangler d1 execute aprilgate-waitlist --file=./schema/auth_orgs.sql --local
--              npx wrangler d1 execute aprilgate-waitlist --file=./schema/auth_orgs.sql --remote
-- (ALTER TABLE ADD COLUMN fails if re-run; the CREATE statements are idempotent.)
-- Then assign data to organizations with scripts/migrate-orgs.mjs (idempotent).
--
-- org_id is nullable (SQLite can't add NOT NULL to existing rows); the data
-- layer (server/org-data.js) refuses any query without an organization, and a
-- row whose org_id is NULL is visible to nobody.

CREATE TABLE IF NOT EXISTS organizations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workos_org_id TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('demo', 'pilot', 'customer')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Email shown in the portal and written to the audit log. WorkOS is the source
-- of truth; this is refreshed at every sign-in. Not kept in the cookie.
CREATE TABLE IF NOT EXISTS auth_users (
  workos_user_id TEXT PRIMARY KEY,
  email          TEXT NOT NULL,
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- WorkOS session IDs (sid) that signed out. Access tokens are stateless, so
-- without this a copied cookie would keep working until its token expired.
CREATE TABLE IF NOT EXISTS auth_revoked_sessions (
  sid        TEXT PRIMARY KEY,
  revoked_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL DEFAULT (datetime('now')),
  user_id    TEXT,               -- WorkOS user ID
  user_email TEXT,
  org_id     INTEGER REFERENCES organizations(id),
  role       TEXT,
  action     TEXT NOT NULL,      -- sign_in, sign_out, switch_org, view, create_deployment, device_event, ...
  target     TEXT,               -- page path or shipment ID
  details    TEXT                -- small JSON, never secrets or WiFi data
);
CREATE INDEX IF NOT EXISTS idx_audit_log_org_at ON audit_log (org_id, at);

ALTER TABLE shipments          ADD COLUMN org_id INTEGER REFERENCES organizations(id);
ALTER TABLE deployment_private ADD COLUMN org_id INTEGER REFERENCES organizations(id);
ALTER TABLE deployment_events  ADD COLUMN org_id INTEGER REFERENCES organizations(id);
CREATE INDEX IF NOT EXISTS idx_shipments_org ON shipments (org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_deployment_events_org ON deployment_events (org_id, shipment_id);
