/**
 * April Gate — the proof bar: one coloured bar per proof on Solana, along a
 * time axis, with its legend. Shared by the operator dashboard and /verify so
 * both draw the same thing. Pure: returns SVG/HTML strings, no DOM access.
 *
 * A proof is { time (unix s), verdict }, verdict one of
 *   "compliant" | "excursion" | "device_missing" | "integrity" | "anchored".
 */

export const VERDICT_LOOK = {
  compliant:      { color: "#0ca30c", icon: "✓", label: "Compliant" },
  excursion:      { color: "#d03b3b", icon: "✕", label: "Excursion" },
  device_missing: { color: "#fab219", icon: "!", label: "Device not reporting" },
  integrity:      { color: "#a259ff", icon: "✕", label: "Integrity event" },   // possible tampering: worse than an excursion
  anchored:       { color: "var(--accent)", icon: "✓", label: "Compliant reading" },
};

/** Median spacing between proofs, in seconds (null with fewer than two). */
export function medianInterval(proofs) {
  const ts = proofs.map((p) => p.time).sort((a, b) => a - b), gaps = [];
  for (let i = 1; i < ts.length; i++) if (ts[i] > ts[i - 1]) gaps.push(ts[i] - ts[i - 1]);
  gaps.sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
}

/**
 * Geometry for a time axis drawn in a W-wide viewBox: x(ms) maps time onto
 * [padL, W - padR]. t0/t1 in ms.
 */
export function axis({ t0, t1, W = 1000, padL = 0, padR = 0 }) {
  if (!(t1 > t0)) t1 = t0 + 60000;
  return { t0, t1, W, padL, padR, x: (ms) => padL + ((ms - t0) / (t1 - t0)) * (W - padL - padR) };
}

/** The bar itself, as an <svg class="strip">. */
export function stripSvg(proofs, ax, intervalSec) {
  const H = 44, iv = intervalSec || medianInterval(proofs) || 60;
  const span = ax.W - ax.padL - ax.padR;
  const w = Math.max(2, (iv * 1000 / (ax.t1 - ax.t0)) * span - 1);
  let svg = '<svg class="strip" viewBox="0 0 ' + ax.W + " " + H + '" preserveAspectRatio="none">' +
    '<rect x="' + ax.padL + '" y="6" width="' + span + '" height="' + (H - 12) +
    '" fill="var(--bg)" stroke="var(--border)" vector-effect="non-scaling-stroke"/>';
  for (const p of proofs) {
    const look = VERDICT_LOOK[p.verdict];
    if (!look || p.time == null) continue;
    const x = Math.min(Math.max(ax.padL, ax.x(p.time * 1000) - w / 2), ax.W - ax.padR - w);
    svg += '<rect x="' + x.toFixed(1) + '" y="8" width="' + w.toFixed(1) + '" height="' + (H - 16) + '" fill="' + look.color + '"/>';
  }
  return svg + "</svg>";
}

/**
 * The legend, every state always listed (so a colour means the same thing on
 * every shipment). `counted`: proofs carry the devices' verdict (current
 * program); otherwise they only anchor compliant readings (legacy).
 */
export function proofKey(counted) {
  const item = (k) => '<span><i style="background:' + VERDICT_LOOK[k].color + '"></i>' +
    VERDICT_LOOK[k].icon + " " + VERDICT_LOOK[k].label + "</span>";
  return '<div class="vkey">' + (counted
    ? ["compliant", "excursion", "integrity", "device_missing"].map(item).join("") +
      '<span><i style="background:var(--bg);border:1px solid var(--border)"></i>No proof</span>'
    : '<span><i style="background:' + VERDICT_LOOK.anchored.color + '"></i>Compliant reading</span>') + "</div>";
}

/** The proof at time tMs (ms), if one lies within 0.6 of an interval of it. */
export function proofAt(proofs, tMs, intervalSec) {
  const iv = (intervalSec || medianInterval(proofs) || 60) * 1000;
  let best = null, bd = Infinity;
  for (const p of proofs) { const d = Math.abs(p.time * 1000 - tMs); if (d < bd) { bd = d; best = p; } }
  return best && bd <= iv * 0.6 ? best : null;
}

/** Time (ms) under a pointer at clientX over an <svg class="strip"> on axis ax, or null. */
export function timeAt(svg, clientX, ax) {
  const box = svg.getBoundingClientRect();
  const vx = (clientX - box.left) / box.width * ax.W;
  if (vx < ax.padL || vx > ax.W - ax.padR) return null;
  return ax.t0 + (vx - ax.padL) / (ax.W - ax.padL - ax.padR) * (ax.t1 - ax.t0);
}
