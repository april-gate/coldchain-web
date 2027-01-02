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

/** "5 min", "15 min", "30 min", "Hourly". */
export const intervalLabel = (m) => (Number(m) === 60 ? "Hourly" : m + " min");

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

/* ── Anchor cadence ("On-chain proof frequency") ──────────────────────────────
 * The gateway anchors proofs in batches. One Solana transaction holds at most
 * MAX_PROOFS_PER_TX proofs (firmware MAX_PROOFS_PER_TX, ~1.2 KB transaction).
 * A batch goes when it is full OR its oldest proof is one cadence old, so the
 * cadence is the longest a proof waits, not how often transactions come:
 *   anchored about every  min(cadence, 20 x reading interval)
 *   transactions per day  readings per day / min(20, readings per cadence)
 * A cadence is offered only if it covers MIN..MAX readings (1..30, both
 * included): never shorter than the reading interval, and more than 30 is
 * always cut short by a full transaction. No fee-waste minimum: per_reading
 * (the costliest) is offered anyway, so hiding cheaper choices helped no one
 * (decided 2026-12-30). A cadence covering exactly 1 reading (hourly at hourly
 * readings) is labelled "(on every reading)" and replaces per_reading there.
 * Labels are deliberately approximate ("Twice a day", "Daily"): the cadence
 * is a maximum, and a full transaction may go sooner. No estimate is shown.
 * Anchored configs are never rewritten: older shipments outside the rule keep
 * their cadence.
 * The firmware maps these names to seconds in provision.py
 * (ANCHOR_CADENCE_SECS); a new name must be added there too. */
export const MAX_PROOFS_PER_TX = 20;
export const MIN_READINGS_PER_ANCHOR = 1;
export const MAX_READINGS_PER_ANCHOR = 30;

/** Seconds a proof may wait; per_reading = 0 (sent at once). weekly: older monitors only. */
export const CADENCE_SECONDS = {
  hourly: 3600, two_hour: 7200, four_hour: 14400, six_hour: 21600,
  twelve_hour: 43200, daily: 86400, weekly: 604800,
};

/** Short names for any cadence, offered or not (pages showing older shipments use them too). */
export const CADENCE_LABELS = {
  per_reading: "On every reading", hourly: "Hourly", two_hour: "Every 2 hours", four_hour: "Every 4 hours",
  six_hour: "Every 6 hours", twelve_hour: "Twice a day", daily: "Daily", weekly: "Weekly",
};

const PER_READING_LABEL = "On every reading (highest cost)";

/** Offered for both deployment types, shortest first; filtered by the reading interval. */
export const CADENCES = [
  { value: "hourly", label: CADENCE_LABELS.hourly },
  { value: "two_hour", label: CADENCE_LABELS.two_hour },
  { value: "four_hour", label: CADENCE_LABELS.four_hour },
  { value: "six_hour", label: CADENCE_LABELS.six_hour },
  { value: "twelve_hour", label: CADENCE_LABELS.twelve_hour },
  { value: "daily", label: CADENCE_LABELS.daily },
  { value: "per_reading", label: PER_READING_LABEL },
];

/** Preferred default per type, when the reading interval allows it. */
export const DEFAULT_CADENCE = { shipment: "hourly", long_term_monitoring: "daily" };

/** Readings one cadence covers (per_reading: 1), or null for an unknown cadence. */
export function readingsPerCadence(cadence, intervalMin) {
  if (cadence === "per_reading") return 1;
  const sec = CADENCE_SECONDS[cadence];
  return sec && intervalMin > 0 ? sec / (intervalMin * 60) : null;
}

function inRange(cadence, intervalMin) {
  const n = readingsPerCadence(cadence, intervalMin);
  return n != null && n >= MIN_READINGS_PER_ANCHOR && n <= MAX_READINGS_PER_ANCHOR;
}

/** The choices for a reading interval, in list order. A batch of exactly one
 *  reading is labelled "(on every reading)" and per_reading is then left out. */
export function allowedCadences(intervalMin) {
  const batched = CADENCES.filter((c) => c.value !== "per_reading" && inRange(c.value, intervalMin))
    .map((c) => (readingsPerCadence(c.value, intervalMin) === 1 ? { ...c, label: c.label + " (on every reading)" } : c));
  const single = batched.some((c) => readingsPerCadence(c.value, intervalMin) === 1);
  return single ? batched : batched.concat(CADENCES.filter((c) => c.value === "per_reading"));
}

/** May a new deployment use this cadence with this reading interval? */
export const cadenceAllowed = (cadence, intervalMin) => allowedCadences(intervalMin).some((c) => c.value === cadence);

/** The type's default if allowed and not one transaction per reading, else the
 *  longest allowed batch (lowest cost). Hourly readings default to Daily. */
export function defaultCadence(type, intervalMin) {
  const pref = DEFAULT_CADENCE[type];
  if (cadenceAllowed(pref, intervalMin) && readingsPerCadence(pref, intervalMin) > 1) return pref;
  const batched = allowedCadences(intervalMin).filter((c) => c.value !== "per_reading");
  return batched.length ? batched[batched.length - 1].value : "per_reading";
}

/** Refusal naming the shortest and longest batch allowed for the interval. */
export function cadenceRangeMessage(intervalMin) {
  const batched = allowedCadences(intervalMin).filter((c) => c.value !== "per_reading");
  const with_ = "With " + intervalLabel(intervalMin).toLowerCase() + " readings, ";
  if (!batched.length) return with_ + "anchor on every reading.";
  const lo = batched[0].label, hi = batched[batched.length - 1].label;
  const perReading = cadenceAllowed("per_reading", intervalMin) ? ", or on every reading" : "";
  return with_ + "choose " + (lo === hi ? lo : lo + " to " + hi).toLowerCase() + perReading + ".";
}

export const MOBILITY_OPTIONS = [
  { value: "stays_put", label: "Stays put (warehouse, lab, cold room)", gps: "at_install_then_on_command" },
  { value: "travels", label: "Travels with its contents (mobile fridge, portable setup)", gps: "always_on" },
];

export const GPS_POLICY_LABELS = {
  at_install_then_on_command: "On request",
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

  const cadence = str(data.anchor_cadence, 20);
  if (!CADENCES.some((c) => c.value === cadence)) return { ...fail("Choose how often to anchor from the list."), field: "cadence" };
  if (!cadenceAllowed(cadence, interval)) return { ...fail(cadenceRangeMessage(interval)), field: "cadence" };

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
