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
 * status: { battery_pct, charging, usb_power, battery_at (unix s) } or null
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
  else if (notCharging(status)) text += " · not charging";
  if (pct != null && status.battery_at) {
    const ageMs = nowMs - status.battery_at * 1000;
    if (ageMs > windowMs) text += " · " + shortAge(ageMs / 1000) + " ago";
  }

  let state = "gray";
  if (reporting && pct != null) state = pct >= LOW_PCT ? "ok" : pct >= CRITICAL_PCT ? "low" : "crit";
  return { state, text };
}

/**
 * Plugged in and not charging, from the latest status only. Older firmware
 * sends no usb_power, so those devices never show it. Display only: never an
 * alert, never in compliance, verdicts or excursions.
 */
export function notCharging(status) {
  return !!status && status.usb_power === 1 && status.charging === 0;
}

const fmtTempC = (c, digits) => Number(c).toFixed(digits) + " °C";
const fmtClockLocal = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const fmtWhenLocal = (ms) => new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const num = (v) => typeof v === "number" && isFinite(v);

/** The first tooltip line: why it is not charging. */
export function chargeHoldMessage(status, { tempC = null, nowMs = Date.now(), fmtTemp = fmtTempC, fmtClock = fmtClockLocal } = {}) {
  const T = (c) => fmtTemp(c, 1), L = (c) => fmtTemp(c, 0);
  const bt = num(status.battery_temp_c) ? status.battery_temp_c : null;
  const window_ = "if the device stays above " + L(10) + " and below " + L(45) + ".";
  switch (status.charge_hold) {
    case "cell_cold":
      return "Waiting for the battery to warm up." + (bt != null ? " Battery at " + T(bt) + ";" : "") +
        (bt != null ? " charging" : " Charging") + " starts at " + L(10) + ".";
    case "cell_too_cold":
      return "Battery too cold to charge (below " + L(-12) + "). Charging starts once it warms to " + L(10) + ".";
    case "cell_hot":
      return "Battery too warm to charge" + (bt != null ? " (" + T(bt) + ")" : "") + ". Charging resumes below " + L(45) + ".";
    case "probe_warming": {
      const at = Date.parse(status.charge_starts_at || "");
      if (isNaN(at)) return "Warming up after the cold. Charging starts soon " + window_;
      if (at <= nowMs) return "Charging should start any minute " + window_;
      return "Warming up after the cold. Charging starts around " + fmtClock(at) + " " + window_;
    }
    case "probe_cold":
      return "Too cold to charge." + (num(tempC) ? " The sensor reads " + T(tempC) + "." : "") +
        " Charging starts after the device has been above " + L(10) + " for about 45 minutes.";
    case "probe_no_reading":
      return "Charging paused: no temperature reading, so the device can't confirm the battery is warm enough.";
    case "full":
      return "Battery full.";
    case "other":
      return "Plugged in, not charging. The charger may be finishing, or the power source may be too weak.";
    default:
      return "Plugged in, not charging.";
  }
}

const RULE = { cell: "battery sensor", cell_too_cold: "battery sensor", probe: "temperature probe" };

/**
 * The "not charging" tooltip, computed when it is shown (so probe_warming's
 * time reads right between readings). → { text, note } or null.
 *   text: the message, then the measurements that came in
 *   note: "as of {reading time}", shown small
 * tempC: the device's latest product temperature (°C) or null.
 */
export function chargeTip(status, { tempC = null, nowMs = Date.now(), fmtTemp = fmtTempC, fmtClock = fmtClockLocal,
                                    fmtWhen = fmtWhenLocal } = {}) {
  if (!notCharging(status)) return null;
  const T = (c) => fmtTemp(c, 1);
  const parts = [];
  if (Number.isInteger(status.battery_pct)) parts.push("Battery " + status.battery_pct + " %");
  if (Number.isInteger(status.battery_mv) && status.battery_mv > 0) parts.push((status.battery_mv / 1000).toFixed(2) + " V");
  if (num(status.battery_temp_c)) parts.push("Battery temp " + T(status.battery_temp_c));
  if (num(tempC)) parts.push("Sensor " + T(tempC));
  if (RULE[status.charge_rule]) parts.push("Decided by: " + RULE[status.charge_rule]);
  const message = chargeHoldMessage(status, { tempC, nowMs, fmtTemp, fmtClock });
  return {
    text: parts.length ? message + "\n" + parts.join(" · ") : message,
    note: status.battery_at ? "as of " + fmtWhen(status.battery_at * 1000) : "",
  };
}
