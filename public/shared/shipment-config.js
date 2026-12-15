/**
 * April Gate — shipment configuration document: canonical form + commitment.
 *
 *   manifest_commitment = sha256(utf8(canonicalConfigString(config)))
 *
 * The whole document is committed — including shipment_id, name, origin,
 * destination and notes — so all of it is tamper-evident, not just the
 * compliance numbers. A recipient holding this JSON can recompute the
 * commitment and compare it to the 32 bytes the Solana program has held since
 * create_shipment.
 *
 * The document carries its own shipment_id. There is no circularity: the PDA is
 * derived from ["shipment", authority, nonce], both known before the
 * transaction is built, and the commitment is only an argument to
 * create_shipment. Derive the PDA first, then hash the document containing it.
 *
 * JSON text is not canonical: key order, indentation and 2 vs 2.0 all vary
 * without changing meaning. Hashing the raw text a shipper pastes would fail
 * for honest reasons. So the document is rebuilt here in a FIXED field order
 * with coerced value types, and that rebuilt string is what gets hashed.
 * Unknown fields are ignored, which lets a shipper attach their own reference
 * numbers without breaking verification.
 *
 * ── VERSIONING ────────────────────────────────────────────────────────────
 * v1.0 IS FROZEN. Never change FIELD_ORDER, the coercions, or V1's rules.
 * Every shipment created before v2.0 is anchored on-chain under v1.0 and is
 * used in live demos: those documents must canonicalize, display and verify
 * exactly as they always have. canonicalConfigString dispatches on the
 * document's own `version`, so v1.0 and v2.0 documents coexist forever.
 *
 * v2.0 = every v1.0 field, same order, same rules, followed by OPTIONAL
 * traceability fields (FSMA 204 key data elements for a shipping event).
 * An optional field that is absent, null, or blank (empty / whitespace-only
 * string) is OMITTED from the canonical string — never serialized as "" —
 * so "not filled in" has exactly one canonical form.
 *
 * v2.0 IS FROZEN too (v2.0 shipments are anchored on devnet).
 *
 * v3.0 = two deployment types, named by a `type` field right after `version`:
 *   "shipment"              — finite trip; estimated_duration bucket replaces
 *                             duration_days; keeps the optional traceability
 *                             fields of v2.0.
 *   "long_term_monitoring"  — open-ended stationary or mobile monitor.
 * Both add reading_interval_min and anchor_cadence. See V3_FIELDS below.
 * v3.0 IS FROZEN (v3.0 shipments are anchored on devnet).
 *
 * v3.1 = long term monitors only: every v3.0 monitor field plus the org's
 * provisioning public key (Ed25519, base64url). The key authorizes setting
 * WiFi on the device over Bluetooth; WiFi itself is never in any config.
 * Its fingerprint is display-only (sha256 of the key, computed when shown),
 * never committed: it would add nothing the key itself doesn't.
 * Shipments stay on v3.0.
 *
 * v3.2 = both deployment types, with the compliance rule committed:
 *   tier   "essential" (the only tier for now)
 *   n_min  the minimum number of devices that must respond in a round. For
 *          Essential it equals num_devices (every device must respond).
 * Shipments: every v3.0 shipment field + n_min. Monitors: every v3.1 field
 * (provisioning key included) + n_min. n_min sits right after num_devices.
 * Each proof on-chain records NR (devices that responded), NC (devices
 * compliant) and an integrity flag; whether a round is compliant is decided by
 * applying THIS committed rule — see proofResult() below.
 *
 * NEVER IN ANY VERSION: private provisioning (WiFi networks, operator name /
 * email / phone). That is a separate record stored off-chain and is never part
 * of this document or its hash.
 *
 * This file is served publicly and has no dependencies, so a third party can
 * fetch it and reproduce any commitment without trusting April Gate.
 * test/shipment-config.test.mjs pins the expected strings and hashes.
 */

/** The version new deployments are created with, per deployment type. */
export const CONFIG_VERSION_FOR = { shipment: "v3.2", long_term_monitoring: "v3.2" };

/** Every version this module can canonicalize. Never remove one. */
export const SUPPORTED_CONFIG_VERSIONS = ["v1.0", "v2.0", "v3.0", "v3.1", "v3.2"];

/** v3.0 deployment types. */
export const DEPLOYMENT_TYPES = ["shipment", "long_term_monitoring"];

/**
 * The committed fields, in the only order that may ever be serialized.
 * `num` fields are coerced to numbers, the rest to strings, so a spreadsheet
 * export that quotes its numbers still verifies.
 */
const FIELD_ORDER = [
  ["version", "str"],
  // Binds the document to one shipment. Without it, two shipments with
  // identical terms — the normal case on a recurring lane — produce an
  // identical commitment, so a document for one would verify against the other
  // and nothing in the document would say which it described.
  ["shipment_id", "str"],
  ["name", "str"],
  ["tier", "str"],
  ["temp_c_min", "num"],
  ["temp_c_max", "num"],
  ["num_devices", "num"],
  ["duration_days", "num"],
  ["origin", "str"],
  ["destination", "str"],
  ["notes", "str"],
];

/**
 * v2.0 only: optional traceability fields, appended after FIELD_ORDER in this
 * fixed order. Ship-from / ship-to are NOT repeated here — they are `origin`
 * and `destination` above.
 *
 * Not yet included: ship date, traceability lot code source, and reference
 * document. Ship date and actual location will come from device timestamps and
 * GPS in the cellular build, not from operator input.
 */
const TRACEABILITY_FIELDS = [
  ["traceability_lot_code", "str"],
  ["product", "str"],          // product description or product ID
  ["quantity", "num"],
  ["quantity_unit", "str"],    // unit of measure, e.g. "cases", "kg"
];

/** Exported so pages can display the traceability fields of a document. */
export const TRACEABILITY_KEYS = TRACEABILITY_FIELDS.map(([k]) => k);

/**
 * v3.0 required fields, per type, in the only order that may be serialized.
 * Enumerated values (estimated_duration, anchor_cadence, mobility, gps_policy)
 * are validated at creation, not here: this module only reproduces the hash.
 */
const V3_HEAD = [
  ["version", "str"],
  ["type", "str"],
  ["shipment_id", "str"],
  ["name", "str"],
  ["tier", "str"],
  ["temp_c_min", "num"],
  ["temp_c_max", "num"],
  ["num_devices", "num"],
  ["reading_interval_min", "num"],
  ["anchor_cadence", "str"],
];
const V3_FIELDS = {
  shipment: [
    ...V3_HEAD,
    ["estimated_duration", "str"],
    ["origin", "str"],
    ["destination", "str"],
    ["notes", "str"],
  ],
  long_term_monitoring: [
    ...V3_HEAD,
    ["deployment_location", "str"],
    ["mobility", "str"],
    ["gps_policy", "str"],
    ["notes", "str"],
  ],
};
/** v3.0 optional fields per type, appended in order and omitted when blank. */
const V3_OPTIONAL = {
  shipment: TRACEABILITY_FIELDS,
  long_term_monitoring: [],
};

/** v3.1: long term monitors with a provisioning key. No other type. */
const V31_FIELDS = {
  long_term_monitoring: [
    ...V3_HEAD,
    ["deployment_location", "str"],
    ["mobility", "str"],
    ["gps_policy", "str"],
    ["provisioning_key", "str"],
    ["notes", "str"],
  ],
};
const V31_OPTIONAL = { long_term_monitoring: [] };

/** v3.2: v3.0 shipment / v3.1 monitor fields, plus n_min right after num_devices. */
const withNMin = (fields) => fields.flatMap((f) => (f[0] === "num_devices" ? [f, ["n_min", "num"]] : [f]));
const V32_FIELDS = {
  shipment: withNMin(V3_FIELDS.shipment),
  long_term_monitoring: withNMin(V31_FIELDS.long_term_monitoring),
};
const V32_OPTIONAL = V3_OPTIONAL;

function coerce(key, kind, raw) {
  if (kind === "num") {
    const n = typeof raw === "string" ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isFinite(n)) {
      throw new TypeError(`shipment configuration field "${key}" must be a number`);
    }
    return n;
  }
  return String(raw);
}

function isBlank(raw) {
  return raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
}

/**
 * Rebuild the document in canonical form and return the exact string to hash.
 * Throws if a committed field is absent — a missing field must never be
 * silently defaulted, because that would let two different shipments produce
 * the same commitment.
 */
export function canonicalConfigString(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new TypeError("shipment configuration must be a JSON object");
  }
  if (!SUPPORTED_CONFIG_VERSIONS.includes(config.version)) {
    throw new TypeError(
      `shipment configuration version must be one of ${SUPPORTED_CONFIG_VERSIONS.map((v) => `"${v}"`).join(", ")}, ` +
      `got ${JSON.stringify(config.version)}`
    );
  }

  if (config.version === "v3.0") return canonicalV3(config, V3_FIELDS, V3_OPTIONAL);
  if (config.version === "v3.1") return canonicalV3(config, V31_FIELDS, V31_OPTIONAL);
  if (config.version === "v3.2") return canonicalV3(config, V32_FIELDS, V32_OPTIONAL);

  // v1.0 and v2.0 share these fields and rules exactly.
  const canonical = {};
  for (const [key, kind] of FIELD_ORDER) {
    const raw = config[key];
    if (raw === undefined || raw === null) {
      throw new TypeError(`shipment configuration is missing "${key}"`);
    }
    canonical[key] = coerce(key, kind, raw);
  }

  if (config.version === "v2.0") {
    for (const [key, kind] of TRACEABILITY_FIELDS) {
      const raw = config[key];
      if (isBlank(raw)) continue;            // omitted, never ""
      canonical[key] = coerce(key, kind, raw);
    }
  }
  return JSON.stringify(canonical);
}

function canonicalV3(config, FIELDS, OPTIONAL) {
  const fields = FIELDS[config.type];
  if (!fields) {
    throw new TypeError(
      `shipment configuration ${config.version} type must be one of ${Object.keys(FIELDS).map((t) => `"${t}"`).join(", ")}, ` +
      `got ${JSON.stringify(config.type)}`
    );
  }
  const canonical = {};
  for (const [key, kind] of fields) {
    const raw = config[key];
    if (raw === undefined || raw === null) {
      throw new TypeError(`shipment configuration is missing "${key}"`);
    }
    canonical[key] = coerce(key, kind, raw);
  }
  for (const [key, kind] of OPTIONAL[config.type]) {
    const raw = config[key];
    if (isBlank(raw)) continue;              // omitted, never ""
    canonical[key] = coerce(key, kind, raw);
  }
  return JSON.stringify(canonical);
}

/** The 32-byte commitment stored on-chain. */
export async function configCommitment(config) {
  const bytes = new TextEncoder().encode(canonicalConfigString(config));
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** Same commitment as lowercase hex, for display and comparison. */
export async function configCommitmentHex(config) {
  return Array.from(await configCommitment(config))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/* ── Compliance rule ────────────────────────────────────────────────────────
 * The rule is part of the committed config (v3.2), so anyone holding the
 * config can apply it to the on-chain facts of each proof and get the same
 * answer. No temperatures are involved.
 */

/** Tiers a new deployment may use. */
export const TIERS = ["essential"];

/**
 * Validate a deployment's rule before it is committed. Returns an error
 * message, or null when valid. Essential requires n_min = device count.
 */
export function validateComplianceRule(tier, nMin, numDevices) {
  if (tier !== "essential") return 'Tier must be "essential".';
  if (!Number.isInteger(nMin) || nMin < 1 || nMin > numDevices) {
    return "n_min must be a whole number between 1 and the number of devices.";
  }
  if (nMin !== numDevices) return "Tier Essential requires every device to respond: n_min must equal the number of devices.";
  return null;
}

/**
 * The rule a config commits to: { tier, nMin, devices }.
 *   v3.2         read from the document.
 *   v3.0 / v3.1  no n_min was committed; these predate the field and were run
 *                as Essential with every device required, so n_min = devices.
 *   older        null (legacy program, no per-round counts on-chain).
 */
export function complianceRule(config) {
  if (!config || typeof config !== "object") return null;
  const devices = Number(config.num_devices);
  if (!Number.isInteger(devices) || devices < 1) return null;
  if (config.version === "v3.2") {
    const nMin = Number(config.n_min);
    if (!Number.isInteger(nMin)) return null;
    return { tier: String(config.tier || "essential"), nMin, devices };
  }
  if (config.version === "v3.0" || config.version === "v3.1") return { tier: "essential", nMin: devices, devices };
  return null;
}

/** One line stating the rule, e.g. "Tier Essential: all 5 devices must respond and be compliant". */
export function ruleText(rule) {
  const tier = rule.tier.charAt(0).toUpperCase() + rule.tier.slice(1);
  const who = rule.nMin >= rule.devices
    ? (rule.devices === 1 ? "the device" : "all " + rule.devices + " devices")
    : "at least " + rule.nMin + " of " + rule.devices + " devices";
  return "Tier " + tier + ": " + who + " must respond and be compliant";
}

/**
 * Apply the committed rule to one proof's on-chain facts.
 *   reporting  NR, devices that responded
 *   agreeing   NC, devices compliant
 *   integrity  0/1 integrity flag (absent on proofs made before the flag existed = 0)
 * Compliant only when NR >= n_min, NC = NR and the flag is 0.
 * Returns { verdict, text }; verdict is one of
 *   "compliant" | "excursion" | "device_missing" | "integrity".
 */
export function proofResult({ reporting, agreeing, integrity = 0 }, rule) {
  const counts = reporting + " of " + rule.devices + " responded";
  if (integrity) return { verdict: "integrity", text: counts + ", " + agreeing + " compliant — not compliant (integrity event)" };
  if (reporting < rule.nMin) return { verdict: "device_missing", text: counts + " — not compliant (a device didn't report)" };
  if (agreeing < reporting) {
    return { verdict: "excursion", text: counts + ", " + agreeing + " compliant — not compliant (excursion or device fault)" };
  }
  return { verdict: "compliant", text: counts + ", " + agreeing + " compliant — compliant" };
}
