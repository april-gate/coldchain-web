/**
 * April Gate — GET /api/me: who is signed in, where, and what they may do.
 * Feeds the portal's session bar (public/operator/session.js). Never returns
 * tokens. `organizations` lists the user's WorkOS memberships that April Gate
 * has registered (the switcher); if WorkOS can't be reached, just the current one.
 */
import { listMemberships } from "../../server/auth/workos.js";
import { json } from "../../server/auth/http.js";

export async function onRequestGet({ env, data }) {
  const a = data.auth;
  let organizations = [{ id: a.workosOrgId, name: a.orgName, status: a.orgStatus, role: a.role }];
  try {
    const memberships = await listMemberships(env, a.userId);
    const ids = memberships.map((m) => m.organization_id).filter(Boolean);
    if (ids.length) {
      const { results } = await env.WAITLIST_DB.prepare(
        `SELECT workos_org_id, name, status FROM organizations WHERE workos_org_id IN (${ids.map(() => "?").join(",")})`
      ).bind(...ids).all();
      const known = new Map(results.map((r) => [r.workos_org_id, r]));
      const list = memberships.filter((m) => known.has(m.organization_id)).map((m) => ({
        id: m.organization_id,
        name: known.get(m.organization_id).name,
        status: known.get(m.organization_id).status,
        role: (m.role && m.role.slug) || null,
      }));
      if (list.length) organizations = list.sort((x, y) => x.name.localeCompare(y.name));
    }
  } catch (err) {
    console.error("[auth] memberships lookup failed:", err && err.message);
  }
  // The New Deployment form preselects this for staff (the only ones who see
  // the network control). Read apart from the session so a missing column
  // can only blank this field, never break sign-in.
  let defaultNetwork = null;
  try {
    const row = await env.WAITLIST_DB.prepare("SELECT default_network FROM organizations WHERE id = ?").bind(a.orgId).first();
    defaultNetwork = (row && row.default_network) || null;
  } catch (err) {
    console.error("[auth] default_network lookup failed:", err && err.message);
  }
  return json({
    ok: true,
    user: { id: a.userId, email: a.email },
    organization: { id: a.workosOrgId, name: a.orgName, status: a.orgStatus, default_network: defaultNetwork },
    role: a.role,
    roles: a.roles,
    can: a.can,
    demo: a.orgStatus === "demo",
    staff_view: a.staffView,
    organizations,
  });
}
