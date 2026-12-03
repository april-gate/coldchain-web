/**
 * April Gate — deployment options and validation for config v3.0.
 *
 * Shared by the New Deployment form (browser) and POST /api/shipments/create
 * (server), so both enforce the same rules. The server is the source of truth.
 *
 * Two deployment types:
 *   shipment              — finite trip, closed at delivery
 *   long_term_monitoring  — open-ended stationary or mobile monitor
 *
 * Private provisioning (operator contact) is validated here too, but it is
 * NEVER part of the anchored config — see validatePrivateProvisioning. WiFi
 * is never sent to the server at all.
 */

export const TEMP_MIN_C = -80;
export const TEMP_MAX_C = 80;

export const READING_INTERVALS_MIN = [5, 15, 30, 60];
export const DEFAULT_READING_INTERVAL_MIN = 15;

/** Shipment "Estimated duration". `days` fills the legacy duration_days column. */
export const ESTIMATED_DURATIONS = [
  { value: "lt_12h", label: "< 12 hours", days: 1 },
  { value: "1_2d", label: "1–2 days", days: 2 },
  { value: "2_4d", label: "2–4 days", days: 4 },
  { value: "3_7d", label: "3–7 days", days: 7 },
  { value: "gt_1w", label: "> 1 week", days: 14 },
  { value: "2w", label: "2 weeks", days: 14 },
  { value: "3w", label: "3 weeks", days: 21 },
  { value: "gt_1m", label: "> 1 month", days: 31 },
];

/** Seconds between chain anchors; per_reading = the reading interval itself. */
const CADENCE_SECONDS = { hourly: 3600, six_hour: 21600, daily: 86400, weekly: 604800 };

export const SHIPMENT_CADENCES = [
  { value: "hourly", label: "Hourly batched", isDefault: true },
  { value: "daily", label: "Daily batched (lowest cost)" },
  { value: "per_reading", label: "Per reading (recommended for parametric insurance)" },
];

export const MONITOR_CADENCES = [
  { value: "weekly", label: "Weekly (cheapest)", help: "Non-regulated, internal use" },
  { value: "daily", label: "Daily (recommended)", help: "Internal monitoring, routine audits", isDefault: true },
  { value: "six_hour", label: "Every 6 hours", help: "Tighter audit windows" },
  { value: "hourly", label: "Hourly", help: "Regulated compliance, insurer contracts" },
  { value: "per_reading", label: "Per reading", help: "Parametric insurance, critical events" },
];

export const MOBILITY_OPTIONS = [
  { value: "stays_put", label: "Stays put (warehouse, lab, cold room)", gps: "at_install_then_on_command" },
  { value: "travels", label: "Travels with its contents (mobile fridge, portable setup)", gps: "always_on" },
];

export const GPS_POLICY_LABELS = {
  at_install_then_on_command: "At install, then on command",
  always_on: "Always on",
};

export const labelOf = (list, value) => (list.find((o) => o.value === value) || {}).label || value;

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * Validate the v3.0-specific config fields for a deployment type.
 * Returns { ok: true, fields } with normalized values, or { ok: false, error }.
 * (Name, tier, temperature and device count are checked by the caller as before;
 * the temperature bounds below apply to v3.0 deployments.)
 */
export function validateDeploymentFields(type, data) {
  const fail = (error) => ({ ok: false, error });
  if (type !== "shipment" && type !== "long_term_monitoring") {
    return fail("Deployment type must be Shipment or Long term monitoring.");
  }

  const tMin = Number(data.temp_c_min), tMax = Number(data.temp_c_max);
  if (!Number.isFinite(tMin) || !Number.isFinite(tMax)) return fail("A valid temperature range (°C) is required.");
  if (tMin < TEMP_MIN_C || tMax > TEMP_MAX_C) return fail(`Temperatures must be between ${TEMP_MIN_C} and +${TEMP_MAX_C} °C.`);
  if (!(tMin < tMax)) return fail("Temperature min must be below max.");

  const interval = Number(data.reading_interval_min);
  if (!READING_INTERVALS_MIN.includes(interval)) {
    return fail("Reading interval must be 5, 15, 30 or 60 minutes.");
  }

  const cadences = type === "shipment" ? SHIPMENT_CADENCES : MONITOR_CADENCES;
  const cadence = str(data.anchor_cadence, 20);
  if (!cadences.some((c) => c.value === cadence)) return fail("Choose a blockchain proof cadence from the list.");
  const cadenceSec = cadence === "per_reading" ? interval * 60 : CADENCE_SECONDS[cadence];
  if (cadenceSec < interval * 60) return fail("Proof cadence cannot be shorter than the reading interval.");

  const fields = { reading_interval_min: interval, anchor_cadence: cadence };

  if (type === "shipment") {
    const d = ESTIMATED_DURATIONS.find((o) => o.value === str(data.estimated_duration, 10));
    if (!d) return fail("Choose an estimated duration from the list.");
    fields.estimated_duration = d.value;
  } else {
    const location = str(data.deployment_location, 200);
    if (!location) return fail("Deployment location is required.");
    const m = MOBILITY_OPTIONS.find((o) => o.value === str(data.mobility, 20));
    if (!m) return fail("Choose whether the monitor stays put or travels.");
    fields.deployment_location = location;
    fields.mobility = m.value;
    fields.gps_policy = m.gps;          // always derived, never taken from input
  }
  return { ok: true, fields };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validate private provisioning. NEVER anchored, never in the config document.
 *   operator: { name?, email?, phone? } — all optional. Who actually buys and
 *   owns a deployment comes from the signed-in account, not from these fields;
 *   they are only a contact the operator chooses to note.
 * WiFi credentials are never accepted: they go only to the device itself
 * (on-site provisioning, later), never to the server or its database.
 * Returns { ok: true, operator } or { ok: false, error }.
 */
export function validatePrivateProvisioning(type, data) {
  const fail = (error) => ({ ok: false, error });
  const wifi = data && data.wifi;
  if (wifi != null && !(Array.isArray(wifi) && wifi.every((w) => !w || (!w.ssid && !w.password)))) {
    return fail("WiFi is configured on the device itself and is never sent to April Gate.");
  }
  const op = (data && data.operator) || {};
  const operator = {
    name: str(op.name, 100),
    email: str(op.email, 200),
    phone: str(op.phone, 40),
  };
  if (operator.email && !EMAIL_RE.test(operator.email)) return fail("Operator info: that email address doesn't look right.");
  if (operator.phone && !/^[+()\d\s.-]{5,40}$/.test(operator.phone)) return fail("Operator info: that phone number doesn't look right.");
  return { ok: true, operator };
}
