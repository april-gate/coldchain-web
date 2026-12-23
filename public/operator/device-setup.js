/**
 * April Gate — Set up WiFi on a long term monitor's device (V3).
 *
 * 1. Verify: the monitor's config is fetched as its canonical string and must
 *    hash to the commitment READ FROM THE CHAIN (not the database). The
 *    provisioning key used on this page comes only from that verified config.
 * 2. Discover: real Bluetooth by default (Chrome / Edge); ?mock_device=1 forces
 *    the mock device for tests and demos. The device must prove it is genuine
 *    against April Gate's identity registry before any WiFi data exists.
 * 3. Send: the operator keeps, changes, removes or adds networks; the complete
 *    new list goes to the device, encrypted to it and signed with the
 *    provisioning key over a fresh challenge.
 *
 * The provisioning PRIVATE key is held only in this module's memory, never
 * logged, stored, put in a URL or sent to any server, and is cleared after each
 * send and when the tab closes. No WiFi data is ever sent to April Gate.
 */

import {
  discoverDevice, sendWifi, loadProvisioningKey, extractProvisioningKey, validateNetworks, fingerprintShort,
  connectBluetoothDevice, NotGenuineError, MAX_WIFI_NETWORKS, keyFingerprint, b64u,
  verifyCommittedConfig, ConfigMismatchError,
} from "/shared/provisioning.js";
import { createMockDevice } from "/shared/provisioning-mock.js";

const el = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const shipmentId = params.get("id") || "";
const MOCK = params.get("mock_device") === "1";
// The monitor's own network: `chain.rpc` on its row (/api/shipments/get, from
// chainFor on the server), the same public record the verify page reads. The
// page's CSP allows only the two public Solana RPCs. No network → nothing read.
let RPC = null;

el("themeToggle").addEventListener("click", () => window.toggleTheme && window.toggleTheme());

const CADENCE = { per_reading: "Per reading", hourly: "Hourly", six_hour: "Every 6 hours", daily: "Daily", weekly: "Weekly" };
const MOBILITY = { stays_put: "Stays put", travels: "Travels with its contents" };
const GPS = { at_install_then_on_command: "At install, then on command", always_on: "Always on" };
const LOCK_TIP = "Locked: anchored on-chain when this monitor was created.";

let doc = null;          // the monitor's committed config, verified against the chain
let keyFp = "";          // display-only fingerprint of doc.provisioning_key
let link = null;         // { transport, registry, disconnect, name }
let device = null;       // result of a genuine handshake
let confirmEmpty = false;

function setStatus(id, text, kind) {
  const s = el(id);
  s.textContent = text || "";
  s.className = "status" + (kind ? " " + kind : "");
}
function fail(msg) {
  el("monitorName").textContent = "";
  el("loadError").textContent = msg;
  el("loadError").hidden = false;
  el("app").hidden = true;
}
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

async function onChainManifest(pda) {
  const r = await fetch(RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [pda, { encoding: "base64" }] }),
  });
  const j = await r.json();
  // An RPC error isn't "no record": let the caller say it couldn't reach the chain.
  if (j.error) throw new Error(j.error.message || "RPC error");
  if (!j.result || !j.result.value) return null;
  // Shipment account: 8 discriminator + 32 authority + 32 nonce, then the 32-byte commitment.
  return hex(b64u.dec(j.result.value.data[0].replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")).slice(72, 104));
}

function renderLocked() {
  const rows = [
    ["Monitor name", doc.name],
    ["Tier", doc.tier],
    ["Temperature range", doc.temp_c_min + " to " + doc.temp_c_max + " °C"],
    ["Devices", doc.num_devices],
    ["Reading interval", doc.reading_interval_min + " min"],
    ["Proof cadence", CADENCE[doc.anchor_cadence] || doc.anchor_cadence],
    ["Location", doc.deployment_location],
    ["Mobility", MOBILITY[doc.mobility] || doc.mobility],
    ["GPS policy", GPS[doc.gps_policy] || doc.gps_policy],
    ["Provisioning key", "fingerprint " + fingerprintShort(keyFp)],
    ["Notes", doc.notes || "—"],
  ];
  const box = el("lockedFields");
  box.textContent = "";
  rows.forEach(([label, value], i) => {
    const l = document.createElement("label");
    l.htmlFor = "lk" + i; l.textContent = label;
    const input = document.createElement("input");
    input.id = "lk" + i; input.value = String(value ?? ""); input.disabled = true; input.title = LOCK_TIP;
    const lock = document.createElement("span");
    lock.className = "lock"; lock.textContent = "🔒"; lock.title = LOCK_TIP; lock.setAttribute("aria-label", LOCK_TIP);
    box.append(l, input, lock);
  });
}

// ── Network rows ────────────────────────────────────────────────────────────
function passwordField(labelText) {
  const wrap = document.createElement("div");
  wrap.className = "field pw";
  wrap.innerHTML = '<label></label><div class="row"><input type="password" class="pass" maxlength="63" autocomplete="off" style="flex:1" />' +
                   '<button type="button" class="icon-btn show">Show</button></div>';
  wrap.querySelector("label").textContent = labelText;
  const input = wrap.querySelector(".pass");
  wrap.querySelector(".show").addEventListener("click", (e) => {
    const shown = input.type === "text";
    input.type = shown ? "password" : "text";
    e.currentTarget.textContent = shown ? "Show" : "Hide";
  });
  input.addEventListener("input", onRowsChanged);
  return wrap;
}

function renderConfigured(ssids) {
  const box = el("configuredRows");
  box.textContent = "";
  for (const ssid of ssids) {
    const row = document.createElement("div");
    row.className = "net-row configured";
    row.dataset.ssid = ssid;
    const name = document.createElement("div");
    name.className = "ssid-fixed"; name.textContent = ssid;
    const action = document.createElement("select");
    action.className = "action";
    action.setAttribute("aria-label", "What to do with " + ssid);
    action.innerHTML = '<option value="keep">Keep</option><option value="change">Change password</option><option value="remove">Remove</option>';
    const pw = passwordField("New password for " + ssid);
    pw.hidden = true;
    action.addEventListener("change", () => { pw.hidden = action.value !== "change"; onRowsChanged(); });
    row.append(name, action, pw);
    box.appendChild(row);
  }
}

function addNewRow() {
  if (totalNetworks() >= MAX_WIFI_NETWORKS) return;
  const row = document.createElement("div");
  row.className = "net-row added";
  row.innerHTML = '<div class="field"><label>New network (SSID)</label><input type="text" class="ssid" maxlength="32" list="scanned" autocomplete="off" spellcheck="false" /></div>' +
                  '<button type="button" class="icon-btn del" aria-label="Don\'t add this network">Cancel</button>';
  row.querySelector(".ssid").addEventListener("input", onRowsChanged);
  row.querySelector(".del").addEventListener("click", () => { row.remove(); onRowsChanged(); });
  row.appendChild(passwordField("Password"));
  el("newRows").appendChild(row);
  onRowsChanged();
}
el("addRow").addEventListener("click", addNewRow);

/** The complete new list, in priority order: configured (kept / changed) first, then added. */
function plan() {
  const entries = [];
  const counts = { keep: 0, change: 0, remove: 0, add: 0 };
  for (const row of el("configuredRows").querySelectorAll(".configured")) {
    const a = row.querySelector(".action").value;
    counts[a]++;
    if (a === "keep") entries.push({ ssid: row.dataset.ssid, keep: true });
    if (a === "change") entries.push({ ssid: row.dataset.ssid, password: row.querySelector(".pass").value });
  }
  for (const row of el("newRows").querySelectorAll(".added")) {
    const ssid = row.querySelector(".ssid").value, password = row.querySelector(".pass").value;
    if (!ssid.trim() && !password) continue;
    counts.add++;
    entries.push({ ssid, password });
  }
  return { entries, counts };
}
function totalNetworks() {
  const { counts } = plan();
  return counts.keep + counts.change + el("newRows").children.length;
}
function onRowsChanged() {
  confirmEmpty = false;
  const { entries, counts } = plan();
  el("summary").textContent =
    `Keep: ${counts.keep} · Change: ${counts.change} · Remove: ${counts.remove} · Add: ${counts.add}`;
  el("addRow").disabled = totalNetworks() >= MAX_WIFI_NETWORKS;
  const btn = el("sendBtn");
  btn.classList.remove("danger");
  btn.textContent = entries.length ? "Send to device" : "Remove all WiFi from device";
}

function clearSecrets() {
  el("privKey").value = "";
  el("keyFile").value = "";
  setStatus("keyStatus", "");
  document.querySelectorAll("#wifiFs .pass").forEach((p) => { p.value = ""; p.type = "password"; });
  document.querySelectorAll("#wifiFs .show").forEach((b) => { b.textContent = "Show"; });
}
addEventListener("pagehide", () => { clearSecrets(); if (link) link.disconnect(); });

el("keyFile").addEventListener("change", async () => {
  const f = el("keyFile").files[0];
  if (!f) return;
  el("keyFile").value = "";
  if (f.size > 4096) { setStatus("keyStatus", "That file is too large to be a provisioning key.", "bad"); return; }
  const key = extractProvisioningKey(await f.text());
  if (!key) { setStatus("keyStatus", "No provisioning key (AGPK1-…) in " + f.name + ".", "bad"); return; }
  el("privKey").value = key;          // only the key, never the rest of the file
  checkKey();
});
el("privKey").addEventListener("input", () => checkKey());

/** Says at once whether the pasted or loaded key is this monitor's, by fingerprint. */
async function checkKey() {
  const text = el("privKey").value;
  if (!text.trim()) { setStatus("keyStatus", ""); return; }
  if (!extractProvisioningKey(text)) {
    setStatus("keyStatus", "That doesn't look like an April Gate provisioning key (it starts with AGPK1-).", "bad");
    return;
  }
  try {
    const k = await loadProvisioningKey(text);
    if (text !== el("privKey").value) return;          // changed while checking
    if (doc && k.publicKey === doc.provisioning_key) {
      setStatus("keyStatus", "Key matches this monitor ✓ (fingerprint " + fingerprintShort(keyFp) + ")", "ok");
    } else {
      setStatus("keyStatus", "This key belongs to a different monitor (its fingerprint is " + fingerprintShort(k.fingerprint) +
        "; this monitor's is " + fingerprintShort(keyFp) + "). Use the key saved when this monitor was created.", "bad");
    }
  } catch (e) {
    setStatus("keyStatus", e.message, "bad");
  }
}

// ── Discover ────────────────────────────────────────────────────────────────
async function connect() {
  if (MOCK) {
    return createMockDevice({
      provisioningPublicKey: doc.provisioning_key,
      counterfeit: el("mockKind").value === "counterfeit",
      networks: [{ ssid: "AprilGate-Lab", password: "lab-password-1" }],
    });
  }
  return connectBluetoothDevice();
}

el("discoverBtn").addEventListener("click", async () => {
  if (link) { link.disconnect(); link = null; }
  device = null;
  el("wifiFs").disabled = true;
  setStatus("discoverStatus", "Looking for the device…");
  try {
    link = await connect();
    device = await discoverDevice(link.transport, link.registry);
    el("scanned").textContent = "";
    for (const ssid of device.visible_networks) {
      const o = document.createElement("option"); o.value = ssid; el("scanned").appendChild(o);
    }
    renderConfigured(device.configured_networks);
    el("newRows").textContent = "";
    if (!device.configured_networks.length) addNewRow();
    onRowsChanged();
    el("wifiFs").disabled = false;
    const name = link.name || "AG-" + device.serial.slice(-4).toUpperCase();
    setStatus("discoverStatus", `Genuine April Gate device · ${name} · serial ${device.serial} · ` +
      (device.configured_networks.length ? `${device.configured_networks.length} network(s) on the device` : "no WiFi on the device yet"), "ok");
  } catch (e) {
    if (link) { link.disconnect(); link = null; }
    if (e && e.name === "NotFoundError") setStatus("discoverStatus", "No device chosen.");
    else setStatus("discoverStatus", e instanceof NotGenuineError ? e.message : "Couldn't connect: " + e.message, "bad");
  }
});

// ── Send ────────────────────────────────────────────────────────────────────
el("sendBtn").addEventListener("click", async () => {
  if (!device || !link) return;
  const { entries } = plan();
  const v = validateNetworks(entries, device.configured_networks);
  if (!v.ok) { setStatus("sendStatus", v.error, "bad"); return; }
  if (!v.networks.length && !confirmEmpty) {
    confirmEmpty = true;
    el("sendBtn").classList.add("danger");
    el("sendBtn").textContent = "Confirm: the device will use cellular only";
    setStatus("sendStatus", "This removes every WiFi network from the device. Click again to confirm.");
    return;
  }
  el("sendBtn").disabled = true;
  setStatus("sendStatus", "Sending…");
  let key = null, sent = false;
  try {
    key = await loadProvisioningKey(el("privKey").value);
    if (key.publicKey !== doc.provisioning_key) {
      throw new Error("That provisioning key belongs to a different monitor (its fingerprint is " + fingerprintShort(key.fingerprint) +
        "; this monitor's is " + fingerprintShort(keyFp) + ").");
    }
    const res = await sendWifi(link.transport, device, key.signingKey, v.networks);
    sent = true;
    setStatus("sendStatus", res.ssids.length
      ? "WiFi updated on the device. Networks on the device: " + res.ssids.join(", ") + "."
      : "All WiFi removed from the device. It will use cellular only.", "ok");
    await recordChange(device.device_id, res.ssids.length);
  } catch (e) {
    setStatus("sendStatus", e.message, "bad");
  } finally {
    key = null;
    clearSecrets();
    el("sendBtn").disabled = false;
    if (sent) {
      // Done with this device: disconnect; Discover again to make another change.
      link.disconnect(); link = null; device = null;
      el("wifiFs").disabled = true;
      setStatus("discoverStatus", "Disconnected. Discover the device again to make another change.");
    }
    onRowsChanged();
  }
});

// ── Change log (counts only, never names or passwords) ──────────────────────
async function recordChange(deviceId, count) {
  try {
    await fetch("/api/shipments/" + encodeURIComponent(shipmentId) + "/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "wifi_updated", device_id: deviceId, network_count: count }),
    });
  } catch { /* the device change succeeded; the log entry is best-effort */ }
  loadLog();
}
async function loadLog() {
  const ul = el("log");
  try {
    const j = await (await fetch("/api/shipments/" + encodeURIComponent(shipmentId) + "/events", { cache: "no-store" })).json();
    ul.textContent = "";
    const events = (j && j.ok && j.events) || [];
    if (!events.length) { const li = document.createElement("li"); li.textContent = "No changes yet."; ul.appendChild(li); return; }
    for (const ev of events) {
      const li = document.createElement("li");
      const when = new Date(ev.created_at.replace(" ", "T") + "Z");
      const n = ev.network_count == null ? "" : ` (${ev.network_count} network${ev.network_count === 1 ? "" : "s"})`;
      li.textContent = "WiFi updated on device " + ev.device_id + n + " by " + ev.actor + " at " +
        (isNaN(when) ? ev.created_at : when.toLocaleString());
      ul.appendChild(li);
    }
  } catch { ul.textContent = ""; }
}

// ── Load and verify the monitor ─────────────────────────────────────────────
(async () => {
  el("backLink").href = "/operator/shipment/" + encodeURIComponent(shipmentId);
  let meta, canon;
  try {
    const q = encodeURIComponent(shipmentId);
    [meta, canon] = await Promise.all([
      fetch("/api/shipments/get?id=" + q, { cache: "no-store" }).then((r) => r.json()),
      fetch("/api/shipments/canonical?id=" + q, { cache: "no-store" }).then((r) => r.json()),
    ]);
  } catch { return fail("Couldn't load this monitor."); }
  if (!meta || !meta.ok) return fail((meta && meta.error) || "Monitor not found.");
  if (meta.shipment.type !== "long_term_monitoring") return fail("WiFi setup is for long term monitors. Shipment devices have no WiFi setup.");
  if (!canon || typeof canon.canonical_config !== "string") return fail("This monitor's configuration couldn't be loaded.");
  if (!meta.shipment.chain || !meta.shipment.chain.rpc) return fail("This monitor's network is unknown, so its record can't be checked.");
  RPC = meta.shipment.chain.rpc;

  // The chain, not the database, decides what this monitor's config is.
  const MISMATCH = new ConfigMismatchError().message;
  let chainHex;
  try { chainHex = await onChainManifest(shipmentId); }
  catch { return fail("Couldn't reach the public record to verify this monitor. Check your connection and reload."); }
  try { doc = await verifyCommittedConfig(canon.canonical_config, chainHex, shipmentId); }
  catch { return fail(MISMATCH); }
  if (!doc.provisioning_key) {
    return fail("This monitor was created before provisioning keys existed, so WiFi can't be set from here.");
  }
  try { keyFp = await keyFingerprint(doc.provisioning_key); } catch { return fail(MISMATCH); }

  el("monitorName").textContent = doc.name + " · " + doc.deployment_location;
  el("keyFp").textContent = fingerprintShort(keyFp);
  el("chainOk").hidden = false;
  renderLocked();
  loadLog();
  el("app").hidden = false;

  if (MOCK) {
    el("mockNote").hidden = false;
    el("discoverBtn").disabled = false;
    return;
  }
  if (!navigator.bluetooth) {
    setStatus("discoverStatus", "Use Chrome or Edge on a laptop to set up WiFi.", "bad");
    return;
  }
  el("discoverBtn").disabled = false;
})();
