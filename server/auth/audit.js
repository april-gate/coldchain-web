/**
 * April Gate — audit log (D1 table audit_log, schema/auth_orgs.sql).
 *
 * Written for: sign-in, sign-out, organization switches, every page view and
 * action by April Gate staff, deployment creation, device-setup actions.
 * `details` is a small JSON object of non-secret facts. Never tokens, WiFi
 * names or passwords, keys or contact details. Logging failures never block the
 * request (they're reported to the console).
 */
const MAX_DETAILS = 1000;

export async function audit(env, auth, action, target = null, details = null) {
  try {
    let d = details == null ? null : JSON.stringify(details);
    if (d && d.length > MAX_DETAILS) d = d.slice(0, MAX_DETAILS);
    await env.WAITLIST_DB.prepare(
      `INSERT INTO audit_log (at, user_id, user_email, org_id, role, action, target, details)
       VALUES (datetime('now'), ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      (auth && auth.userId) || null, (auth && auth.email) || null, (auth && auth.orgId) || null,
      (auth && auth.role) || null, String(action).slice(0, 64), target == null ? null : String(target).slice(0, 300), d
    ).run();
  } catch (err) {
    console.error("audit_log insert failed:", err && err.message);
  }
}
