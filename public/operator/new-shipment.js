import {
  READING_INTERVALS_MIN, DEFAULT_READING_INTERVAL_MIN, ESTIMATED_DURATIONS,
  allowedCadences, defaultCadence, anchorSummary, MOBILITY_OPTIONS,
  validateDeploymentFields, validatePrivateProvisioning,
} from "/shared/deployment-options.js";
import { generateProvisioningKey, fingerprintShort } from "/shared/provisioning.js";

const PRESETS = { frozen:{min:-25,max:-15}, refrigerated:{min:2,max:8}, cool:{min:8,max:15}, ambient:{min:15,max:25} };

const el = (id) => document.getElementById(id);
const tempPreset = el("tempPreset"), numDevices = el("numDevices"),
      form = el("shipForm"), submitBtn = el("submitBtn"), topError = el("topError");
let type = new URLSearchParams(location.search).get("type") === "monitoring" ? "long_term_monitoring" : "shipment";

// ── Network: April Gate staff only. Everyone else never sees it, never sends
//    it (the server answers 403 if they do) and gets the organization's default.
let staffNetwork = false;
fetch("/api/me", { cache:"no-store", credentials:"same-origin" })
  .then((r) => r.json())
  .then((me) => {
    if (!me || !me.ok || !Array.isArray(me.roles) || !me.roles.includes("staff")) return;
    const def = me.organization && me.organization.default_network;
    if (def === "devnet" || def === "mainnet") el("network").value = def;
    staffNetwork = true;
    el("networkField").classList.remove("hidden");
  })
  .catch(() => {});

const fillSelect = (sel, opts, def) => {
  sel.innerHTML = opts.map(o => '<option value="' + o.value + '"' + (o.value === def ? " selected" : "") + ">" + o.label + "</option>").join("");
};
fillSelect(el("interval"), READING_INTERVALS_MIN.map(m => ({ value:String(m), label:m + " min" })), String(DEFAULT_READING_INTERVAL_MIN));
fillSelect(el("duration"), ESTIMATED_DURATIONS, "2_4d");
fillSelect(el("mobility"), MOBILITY_OPTIONS, "stays_put");

function setError(id, on){ el(id).closest(".field").classList.toggle("has-error", !!on); }

// ── Tabs ──
// Only the cadences that make sense for the reading interval (shared rule in
// deployment-options.js, enforced by the server too). Changing the interval
// keeps the chosen cadence if it is still allowed.
const intervalMin = () => Number(el("interval").value);
function fillCadences(){
  const iv = intervalMin(), cur = el("cadence").value;
  const opts = allowedCadences(iv);
  fillSelect(el("cadence"), opts, opts.some(o => o.value === cur) ? cur : defaultCadence(type, iv));
  onCadenceChange();
}
function onCadenceChange(){
  const c = allowedCadences(intervalMin()).find(o => o.value === el("cadence").value);
  el("cadenceHelp").textContent = (type === "shipment" ? "" : (c && c.help) || "");
  el("cadenceEst").textContent = c ? anchorSummary(c.value, intervalMin()) : "";
  setError("cadence", false);
}
function applyType(){
  document.querySelectorAll(".type-tab").forEach(b => b.setAttribute("aria-selected", String(b.dataset.type === type)));
  document.querySelectorAll("[data-for]").forEach(n => { n.hidden = n.dataset.for !== type; });
  const mon = type === "long_term_monitoring";
  el("nameLabel").textContent = mon ? "Monitor name" : "Shipment name";
  el("name").placeholder = mon ? "e.g., NE corner cold room" : "e.g., Osetra caviar lot #4471, BOS→DEN";
  el("cadence").value = "";
  fillCadences();
  submitBtn.textContent = mon ? "Create Monitor" : "Create Shipment";
  document.title = "April Gate | New " + (mon ? "Monitor" : "Shipment");
  const url = new URL(location.href);
  if (mon) url.searchParams.set("type", "monitoring"); else url.searchParams.delete("type");
  history.replaceState(null, "", url);
  topError.classList.remove("show");
}
document.querySelectorAll(".type-tab").forEach(b => b.addEventListener("click", () => { type = b.dataset.type; applyType(); }));
el("cadence").addEventListener("change", onCadenceChange);
el("interval").addEventListener("change", fillCadences);

// ── Tier, temperature presets, route mirror. Only Essential is offered for now
//    (Assured and Fortified are listed, disabled). April Gate sets each tier's
//    compliance rule; for Essential every device must respond and be compliant. ──
const TIER_HELP = { Essential:"Essential: every device must report compliant in each round." };
const tier = el("tier");
tier.addEventListener("change", () => { el("tierHelp").textContent = TIER_HELP[tier.value] || ""; });
function onPresetChange(){ el("customTemp").classList.toggle("hidden", tempPreset.value !== "custom"); }
tempPreset.addEventListener("change", onPresetChange);
onPresetChange();
function syncRoute(){
  el("traceFrom").textContent = el("origin").value.trim() || "—";
  el("traceTo").textContent = el("destination").value.trim() || "—";
}
el("origin").addEventListener("input", syncRoute);
el("destination").addEventListener("input", syncRoute);
syncRoute();

// ── Mobility → location tracking (stored as gps_policy, an anchored key; derived, the server derives it too) ──
function onMobilityChange(){
  const travels = el("mobility").value === "travels";
  el("mobilityHelp").classList.toggle("hidden", !travels);
  el("gpsLine").classList.toggle("hidden", !travels);   // hidden when it stays put
}
el("mobility").addEventListener("change", onMobilityChange);
onMobilityChange();

// ── Temperature unit. °F only changes what is shown and how a custom range is
//    typed: presets keep their exact °C values, a typed °F range becomes °C once
//    here, and the config, database and Verify are always °C. The unit is saved
//    with the shipment as its display preference (temp_display_unit, never anchored). ──
const T = window.AGTemp;
const PRESET_NAMES = { frozen:"Frozen", refrigerated:"Refrigerated", cool:"Cool", ambient:"Ambient" };
let unit = T.getUnit();
const minus = (s) => s.replace(/-/g, "−");
function customTyped(){
  const mn = parseFloat(el("tempMin").value), mx = parseFloat(el("tempMax").value);
  return Number.isNaN(mn) || Number.isNaN(mx) ? null : { min:mn, max:mx };
}
function resolveTemp(){
  if (tempPreset.value !== "custom") return PRESETS[tempPreset.value];
  const t = customTyped();
  return t ? T.toAnchoredC(t.min, t.max, unit) : null;
}
function renderUnit(){
  document.querySelectorAll(".unit-toggle button").forEach(b => b.setAttribute("aria-checked", String(b.dataset.unit === unit)));
  for (const opt of tempPreset.options) {
    const p = PRESETS[opt.value];
    if (p) opt.textContent = PRESET_NAMES[opt.value] + " · " + minus(T.fmtRange(p.min, p.max, unit));
  }
  const u = unit === "F" ? "°F" : "°C";
  el("tempMinLabel").textContent = "Min " + u;
  el("tempMaxLabel").textContent = "Max " + u;
  const lim = unit === "F" ? [-112, 176] : [-80, 80];
  ["tempMin", "tempMax"].forEach(id => { el(id).min = lim[0]; el(id).max = lim[1]; });
  el("err-temp").textContent = "Enter a min below the max, both between " + minus(String(lim[0])) + " and +" + lim[1] + " " + u + ".";
  updateTempNote();
}
function updateTempNote(){
  const t = resolveTemp(), typed = tempPreset.value === "custom" ? customTyped() : null;
  const warn = typed ? minus(T.unitWarning(typed.min, typed.max, unit)) : "";
  el("unitWarn").textContent = warn;
  el("unitWarn").classList.toggle("hidden", !warn);
  const note = el("unitNote");
  note.classList.toggle("hidden", unit !== "F");
  if (unit === "F") note.textContent = "Shown in °F for you. The shipment configuration and the Verify page always use °C" +
    (t ? ": " + minus(T.fmtRange(t.min, t.max, "C")) + "." : ".");
}
function setUnit(next){
  if (next === unit) return;
  // Convert what was typed; never reread the same numbers in the new unit.
  ["tempMin", "tempMax"].forEach(id => {
    const v = parseFloat(el(id).value);
    if (Number.isNaN(v)) return;
    el(id).value = next === "F" ? T.num(T.cToF(v), 1) : T.num(T.fToC(v), 2);
  });
  unit = next; T.setUnit(next); renderUnit();
}
document.querySelectorAll(".unit-toggle button").forEach(b => b.addEventListener("click", () => setUnit(b.dataset.unit)));
tempPreset.addEventListener("change", updateTempNote);
["tempMin", "tempMax"].forEach(id => el(id).addEventListener("input", updateTempNote));
renderUnit();
function showInline(errId, msg, section){
  const span = el(errId);
  span.textContent = msg || "";
  span.style.display = msg ? "block" : "none";
  if (msg && section) el(section).open = true;
}

applyType();

// Theme toggle (no inline handlers: this page runs under a strict CSP).
el("themeToggle").addEventListener("click", () => window.toggleTheme && window.toggleTheme());

// ── Provisioning key (monitors) ────────────────────────────────────────────
// Generated in this browser. Only the PUBLIC key is ever sent; the private key
// text exists only while the Save dialog is open, then is dropped.
let provKey = null;              // { publicKey, fingerprint }
let privateKeyText = null;       // only between Generate and closing the dialog

// One provisioning key per organization. Organizations arrive with sign-in;
// until then there is no stored org key to reuse.
// TODO(sign-in): look up the signed-in org's provisioning public key.
async function orgProvisioningKey(){ return null; }

(async () => {
  const org = await orgProvisioningKey();
  if (!org) return;
  provKey = org;
  el("newKeyArea").hidden = true;
  el("orgKeyNote").hidden = false;
  el("orgKeyNote").textContent = "Using your organization's provisioning key (fingerprint " + fingerprintShort(org.fingerprint) + ")";
})();

el("genKey").addEventListener("click", async () => {
  const k = await generateProvisioningKey();
  provKey = { publicKey: k.publicKey, fingerprint: k.fingerprint };
  privateKeyText = k.privateKeyText;
  el("provKeyPub").value = k.publicKey;
  el("provKeyFp").textContent = "Fingerprint " + fingerprintShort(k.fingerprint);
  el("genKey").textContent = "Re-generate provisioning key";
  el("genKey").classList.add("secondary");      // the next step is Save private key
  el("saveKey").classList.remove("secondary");
  el("saveKey").disabled = false;
  el("saveKey").textContent = "Save private key";
  el("keySaved").checked = false;
  el("keySaved").disabled = true;       // enabled once the key has been shown
  showInline("err-provkey", "");
});

const dialog = el("keyDialog");
el("saveKey").addEventListener("click", () => {
  if (!privateKeyText) return;
  el("keyText").value = privateKeyText;
  dialog.showModal();
});
el("copyKey").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(el("keyText").value); el("copyKey").textContent = "Copied"; }
  catch { el("keyText").select(); el("copyKey").textContent = "Press Ctrl/Cmd+C"; }
});
el("downloadKey").addEventListener("click", () => {
  // The file holds the key and nothing else, so "Load key from file" reads exactly it.
  // Named after the deployment so the right file is easy to pick later.
  const text = el("keyText").value.trim() + "\n";
  const slug = (el("name").value || "monitor").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "monitor";
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url; a.download = "april-gate-key-" + slug + "-" + provKey.fingerprint.slice(0, 8) + ".txt";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
function closeKeyDialog(){
  // Shown once: drop the private key from the page for good.
  el("keyText").value = "";
  privateKeyText = null;
  el("saveKey").disabled = true;
  el("saveKey").textContent = "Private key shown. Saved?";
  el("saveKey").classList.add("secondary");     // the next step is the checkbox
  el("keySaved").disabled = false;
  el("copyKey").textContent = "Copy";
  if (dialog.open) dialog.close();
}
el("closeKey").addEventListener("click", closeKeyDialog);
dialog.addEventListener("cancel", (e) => { e.preventDefault(); closeKeyDialog(); });

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  topError.classList.remove("show");
  let ok = true;
  const mon = type === "long_term_monitoring";

  const name = el("name").value.trim();
  setError("name", !name); if (!name) ok = false;

  const temp = resolveTemp();
  const nd = parseInt(numDevices.value,10);
  const badDevices = !Number.isInteger(nd) || nd < 1 || nd > 32;   // MAX_DEVICES on-chain
  setError("numDevices", badDevices); if (badDevices) ok = false;

  const payload = {
    type, name, tier: tier.value,
    temp_c_min: temp ? temp.min : null, temp_c_max: temp ? temp.max : null,
    temp_display_unit: unit,
    num_devices: nd,
    reading_interval_min: Number(el("interval").value),
    ...(staffNetwork && { network: el("network").value }),
    anchor_cadence: el("cadence").value,
    notes: el("notes").value.trim(),
  };
  if (mon) {
    payload.provisioning_key = provKey ? provKey.publicKey : "";
    const keyErr = !provKey ? "Generate a provisioning key first."
                 : (!el("orgKeyNote").hidden || el("keySaved").checked) ? ""
                 : "Save the provisioning key, then tick \"I've saved the provisioning key\".";
    showInline("err-provkey", keyErr, "wifiSection");
    if (keyErr) ok = false;
    payload.deployment_location = el("location").value.trim();
    payload.mobility = el("mobility").value;
    setError("location", !payload.deployment_location); if (!payload.deployment_location) ok = false;
  } else {
    payload.estimated_duration = el("duration").value;
    payload.origin = el("origin").value.trim();
    payload.destination = el("destination").value.trim();
    const qtyRaw = el("quantity").value.trim();
    const qty = qtyRaw === "" ? null : Number(qtyRaw);
    const badQty = qty !== null && !(Number.isFinite(qty) && qty > 0);
    setError("quantity", badQty);
    if (badQty) { ok = false; el("traceSection").open = true; }
    payload.traceability_lot_code = el("tlc").value.trim();
    payload.product = el("product").value.trim();
    payload.quantity = qty;
    payload.quantity_unit = el("quantityUnit").value.trim();
  }

  // Same rules as the server (shared module).
  const v = validateDeploymentFields(type, payload);
  const tempErr = !temp || (!v.ok && /temperature/i.test(v.error));
  el("err-temp").closest(".field").classList.toggle("has-error", tempErr);
  if (tempErr) ok = false;
  const cadErr = !v.ok && v.field === "cadence" ? v.error : "";
  el("err-cadence").textContent = cadErr;
  setError("cadence", !!cadErr); if (cadErr) ok = false;

  // Private provisioning — sent separately, never part of the config.
  // WiFi is deliberately absent: it only ever goes to the device.
  payload.private_provisioning = {
    operator: { name: el("opName").value.trim(), email: el("opEmail").value.trim(), phone: el("opPhone").value.trim() },
  };
  const p = validatePrivateProvisioning(type, payload.private_provisioning);
  const opErr = p.ok ? "" : p.error;
  showInline("err-operator", opErr, "operatorSection");
  if (opErr) ok = false;

  if (ok && !v.ok) { topError.textContent = v.error; topError.classList.add("show"); ok = false; }
  if (!ok) return;

  submitBtn.disabled = true; const orig = submitBtn.textContent;
  submitBtn.textContent = "Creating on-chain…";
  try {
    const res = await fetch("/api/shipments/create", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload)
    });
    // Read as text first: a missing Functions bundle answers with an empty
    // 405 or HTML, and res.json() would hide the real failure.
    const body = await res.text();
    let data = null;
    try { data = body ? JSON.parse(body) : null; } catch (_) {}
    if (!data) throw new Error("Server returned a non-JSON response (HTTP " + res.status + "). The API may not be deployed.");
    if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
    location.href = "/operator/shipment/" + encodeURIComponent(data.shipment_id) + "?created=1";
  } catch (err) {
    submitBtn.disabled = false; submitBtn.textContent = orig;
    topError.textContent = "Could not create " + (mon ? "monitor" : "shipment") + ": " + err.message;
    topError.classList.add("show");
    topError.scrollIntoView({ behavior:"smooth", block:"center" });
  }
});

// ── (i) tooltips: hover or keyboard focus shows one; tap toggles it on touch. ──
(function(){
  const tip = document.createElement("div");
  tip.className = "tip"; tip.setAttribute("role", "tooltip"); tip.id = "agTip"; tip.hidden = true;
  document.body.appendChild(tip);
  let owner = null;
  function show(btn){
    const text = btn.getAttribute("data-tip"); if (!text) return;
    owner = btn; tip.textContent = text; tip.hidden = false; btn.setAttribute("aria-describedby", "agTip");
    const r = btn.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    let top = r.bottom + 8; if (top + h > innerHeight - 8) top = Math.max(8, r.top - h - 8);
    tip.style.left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), innerWidth - w - 8) + "px";
    tip.style.top = top + "px";
  }
  function hide(){ if (owner) owner.removeAttribute("aria-describedby"); owner = null; tip.hidden = true; }
  document.addEventListener("mouseover", e => { const b = e.target.closest && e.target.closest(".info"); if (b) show(b); });
  document.addEventListener("mouseout", e => { if (e.target.closest && e.target.closest(".info")) hide(); });
  document.addEventListener("focusin", e => { if (e.target.classList && e.target.classList.contains("info")) show(e.target); });
  document.addEventListener("focusout", e => { if (e.target === owner) hide(); });
  document.addEventListener("click", e => {
    const b = e.target.closest && e.target.closest(".info");
    if (b) { e.preventDefault(); owner === b ? hide() : show(b); } else hide();
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") hide(); });
  addEventListener("scroll", hide, { passive:true });
})();
