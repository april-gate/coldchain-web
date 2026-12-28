/* April Gate: temperature units (window.AGTemp).
 *
 * °F only changes what people see and how they type a range in. Everything
 * stored, anchored and verified is degrees Celsius: temp_c_min / temp_c_max in
 * the database, the config JSON, ingest messages, readings and the public
 * Verify page. All shipments before °F existed were entered in °C.
 *
 * Each shipment saves its display unit (shipments.temp_display_unit, private, never
 * anchored); its operator page and dashboard show temperatures in that unit.
 * The new deployment form starts on the unit last picked in this browser.
 *
 * A range typed in °F is converted to °C once, at creation, to 2 decimals and
 * rounded inward (min up, max down) so it is never wider than what was typed:
 * 36 to 46 °F -> 2.23 to 7.77 °C, shown back as 36 to 46 °F. Presets keep their
 * exact °C values; only their labels change.
 *
 * A classic script (no import/export) so inline page scripts can use it too.
 */
(function (root) {
  var KEY = "ag-temp-unit";

  function cToF(c) { return c * 9 / 5 + 32; }
  function fToC(f) { return (f - 32) * 5 / 9; }
  // Strip float noise (2.0000000004) before ceil/floor decides a digit.
  function clean(x) { return Math.round(x * 1e6) / 1e6; }

  /** A °F range as the °C range to anchor: 2 decimals, rounded inward. */
  function fRangeToC(fMin, fMax) {
    return { min: Math.ceil(clean(fToC(fMin) * 100)) / 100,
             max: Math.floor(clean(fToC(fMax) * 100)) / 100 };
  }

  /** A typed range in either unit as the °C range to anchor. */
  function toAnchoredC(min, max, unit) {
    return unit === "F" ? fRangeToC(min, max) : { min: min, max: max };
  }

  function getUnit() {
    try { return localStorage.getItem(KEY) === "F" ? "F" : "C"; } catch (e) { return "C"; }
  }
  function setUnit(u) {
    try { localStorage.setItem(KEY, u === "F" ? "F" : "C"); } catch (e) {}
  }

  /** "2.5" not "2.50", "36" not "36.0": a number to at most `digits` decimals. */
  function num(x, digits) {
    var s = (Math.round(x * Math.pow(10, digits)) / Math.pow(10, digits)).toFixed(digits);
    if (s.indexOf(".") >= 0) s = s.replace(/0+$/, "").replace(/\.$/, "");
    return s === "-0" ? "0" : s;
  }

  /** One °C value shown in `unit`, always with its unit. */
  function fmt(c, unit, digits) {
    if (c == null || !isFinite(c)) return "—";
    var d = digits == null ? 2 : digits;
    return unit === "F" ? cToF(c).toFixed(d) + " °F" : Number(c).toFixed(d) + " °C";
  }

  /** A °C range shown in `unit`, e.g. "2 to 8 °C" or "35.6 to 46.4 °F". */
  function fmtRange(cMin, cMax, unit) {
    if (cMin == null && cMax == null) return "—";
    if (unit === "F") return num(cToF(cMin), 1) + " to " + num(cToF(cMax), 1) + " °F";
    return num(cMin, 2) + " to " + num(cMax, 2) + " °C";
  }

  /** A bare number in `unit` for chart axes, where the unit is shown once nearby. */
  function axis(c, unit) { return (unit === "F" ? cToF(c) : c).toFixed(1); }

  // The standard ranges, so a range typed in the other unit's numbers stands out.
  var C_RANGES = [[-25, -15], [2, 8], [8, 15], [15, 25]];
  var F_RANGES = [[-13, 5], [35.6, 46.4], [36, 46], [46.4, 59], [46, 59], [59, 77]];
  function same(a, b) { return Math.abs(a - b) < 0.05; }
  function matches(list, mn, mx) {
    return list.some(function (r) { return same(r[0], mn) && same(r[1], mx); });
  }

  /**
   * A warning when a typed range looks like it was meant in the other unit,
   * or "" when it looks fine. Mixed-up units have caused real excursions.
   */
  function unitWarning(min, max, unit) {
    if (!isFinite(min) || !isFinite(max)) return "";
    if (unit === "F") {
      if (matches(C_RANGES, min, max)) {
        var c = fRangeToC(min, max);   // the °C range that would be stored
        return min + " to " + max + " are the usual °C numbers, but this range is in °F (" +
               fmtRange(c.min, c.max, "C") + "). Did you mean °C?";
      }
      return "";
    }
    if (matches(F_RANGES, min, max))
      return min + " to " + max + " are the usual °F numbers, but this range is in °C. Did you mean °F?";
    if (max > 30)
      return "Up to " + max + " °C is warm for cold goods. Did you mean °F?";
    return "";
  }

  root.AGTemp = { KEY: KEY, cToF: cToF, fToC: fToC, fRangeToC: fRangeToC, toAnchoredC: toAnchoredC,
                  getUnit: getUnit, setUnit: setUnit, fmt: fmt, fmtRange: fmtRange, axis: axis,
                  num: num, unitWarning: unitWarning };
})(typeof window !== "undefined" ? window : globalThis);
