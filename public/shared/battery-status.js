/**
 * April Gate — battery line and card colour for a device on the dashboard.
 * Latest value only (schema/device_status.sql); never part of compliance.
 *
 *   gray  not reporting: last reading older than 2 × the reading interval,
 *         or no battery value ever reported. Wins over the battery colour.
 *   ok    battery_pct ≥ 30
 *   low   20 ≤ battery_pct < 30
 *   crit  battery_pct < 20
 *
 * The number is always in the text: colour is never the only signal.
 */
export const LOW_PCT = 30;
export const CRITICAL_PCT = 20;
const DEFAULT_INTERVAL_SEC = 300;

/** "12 min", "3 h", "2 d": short ages for the battery line. */
export function shortAge(sec) {
  const m = Math.floor(Math.max(0, sec) / 60);
  if (m < 1) return "under 1 min";
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60);
  if (h < 48) return h + " h";
  return Math.floor(h / 24) + " d";
}

/**
 * status: { battery_pct, charging, battery_at (unix s) } or null
 * lastReadingMs: the device's newest reading (ms) or null
 * intervalSec: the deployment's reading interval
 * → { state: "gray" | "ok" | "low" | "crit", text }
 */
export function batteryView({ status, lastReadingMs, intervalSec, nowMs = Date.now() }) {
  const windowMs = 2 * (intervalSec > 0 ? intervalSec : DEFAULT_INTERVAL_SEC) * 1000;
  const pct = status && Number.isInteger(status.battery_pct) ? status.battery_pct : null;
  const reporting = lastReadingMs != null && nowMs - lastReadingMs <= windowMs;

  let text = "Battery " + (pct == null ? "—" : pct + "%");
  if (pct != null && status.charging === 1) text += " · charging";
  if (pct != null && status.battery_at) {
    const ageMs = nowMs - status.battery_at * 1000;
    if (ageMs > windowMs) text += " · " + shortAge(ageMs / 1000) + " ago";
  }

  let state = "gray";
  if (reporting && pct != null) state = pct >= LOW_PCT ? "ok" : pct >= CRITICAL_PCT ? "low" : "crit";
  return { state, text };
}
