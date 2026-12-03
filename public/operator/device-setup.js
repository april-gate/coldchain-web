/**
 * April Gate — Set up WiFi on a long term monitor's device (V3, Part A2).
 *
 * The operator's provisioning PRIVATE key is pasted on this page. It is held
 * only in this module's memory, never logged, stored, put in a URL or sent to
 * any server, and cleared after each send and when the tab closes.
 *
 * Discover device needs firmware support for ag-prov/1 over Bluetooth, which is
 * not released yet. Until then it runs only behind ?mock_device=1, against the
 * mock device (/shared/provisioning-mock.js), which speaks the same protocol.
 */

import {
  discoverDevice, sendWifi, loadProvisioningKey, validateNetworks, fingerprintShort,
  connectBluetoothDevice, NotGenuineError, MAX_WIFI_NETWORKS, keyFingerprint,
} from "/shared/provisioning.js";
import { createMockDevice } from "/shared/provisioning-mock.js";

const el = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const shipmentId = params.get("id") || "";
const MOCK = params.get("mock_device") === "1";

el("themeToggle").addEventListener("click", () => window.toggleTheme && window.toggleTheme());

const CADENCE = { per_reading: "Per reading", hourly: "Hourly", six_hour: "Every 6 hours", daily: "Daily", weekly: "Weekly" };
const MOBILITY = { stays_put: "Stays put", travels: "Travels with its contents" };
const GPS = { at_install_then_on_command: "At install, then on command", always_on: "Always on" };
const LOCK_TIP = "Locked: anchored on-chain when this monitor was created.";

let doc = null;          // the monitor's committed config
let keyFp = "";          // display-only fingerprint of doc.provisioning_key
let session = null;      // { transport, device } after a genuine handshake

function setStatus(id, text, kind) {
  const s = el(id);
  s.textContent = text || "";
  s.className = "status" + (kind ? " " + kind : "");
}
function fail(msg) {
  el("monitorName").textContent = "";
  el("loadError").textContent = msg;
  el("loadError").hidden = false;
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

// ── WiFi rows ───────────────────────────────────────────────────────────────
function addRow() {
  const rows = el("wifiRows");
  if (rows.children.length >= MAX_WIFI_NETWORKS) return;
  const n = rows.children.length + 1;
  const row = document.createElement("div");
  row.className = "wifi-row";
  row.innerHTML =
    '<div class="field"><label>WiFi SSID ' + n + '</label><input type="text" class="ssid" maxlength="32" list="scanned" autocomplete="off" spellcheck="false" /></div>' +
    '<div class="field"><label>WiFi password</label><input type="password" class="pass" maxlength="63" autocomplete="off" /></div>' +
    '<button type="button" class="icon-btn show">Show</button>' +
    '<button type="button" class="icon-btn del" aria-label="Remove this network">×</button>';
  const pass = row.querySelector(".pass");
  row.querySelector(".show").addEventListener("click", (e) => {
    const shown = pass.type === "text";
    pass.type = shown ? "password" : "text";
    e.currentTarget.textContent = shown ? "Show" : "Hide";
  });
  row.querySelector(".del").addEventListener("click", () => { row.remove(); syncAdd(); });
  rows.appendChild(row);
  syncAdd();
}
function syncAdd() {
  el("addRow").disabled = el("wifiRows").children.length >= MAX_WIFI_NETWORKS;
  el("sendBtn").textContent = el("wifiRows").children.length ? "Send to device" : "Remove all WiFi from device";
}
el("addRow").addEventListener("click", addRow);

function readRows() {
  return Array.from(el("wifiRows").querySelectorAll(".wifi-row")).map((r) => ({
    ssid: r.querySelector(".ssid").value, password: r.querySelector(".pass").value,
  }));
}
function clearSecrets() {
  el("privKey").value = "";
  el("keyFile").value = "";
  el("wifiRows").querySelectorAll(".pass").forEach((p) => { p.value = ""; p.type = "password"; });
  el("wifiRows").querySelectorAll(".show").forEach((b) => { b.textContent = "Show"; });
}
addEventListener("pagehide", clearSecrets);

el("keyFile").addEventListener("change", async () => {
  const f = el("keyFile").files[0];
  if (!f) return;
  if (f.size > 4096) { setStatus("sendStatus", "That file is too large to be a provisioning key.", "bad"); return; }
  el("privKey").value = await f.text();
  el("keyFile").value = "";
});

// ── Discover ────────────────────────────────────────────────────────────────
async function connect() {
  if (MOCK) {
    const mock = await createMockDevice({
      provisioningPublicKey: doc.provisioning_key,
      counterfeit: el("mockKind").value === "counterfeit",
    });
    return { transport: mock.transport, registry: mock.registry };
  }
  return connectBluetoothDevice();
}

el("discoverBtn").addEventListener("click", async () => {
  session = null;
  el("wifiFs").disabled = true;
  setStatus("discoverStatus", "Looking for the device…");
  try {
    const { transport, registry } = await connect();
    const device = await discoverDevice(transport, registry);
    session = { transport, device };
    el("scanned").textContent = "";
    for (const ssid of device.visible_networks) {
      const o = document.createElement("option"); o.value = ssid; el("scanned").appendChild(o);
    }
    if (!el("wifiRows").children.length) addRow();
    el("wifiFs").disabled = false;
    setStatus("discoverStatus", "Genuine April Gate device · " + device.device_id + " · serial " + device.serial, "ok");
  } catch (e) {
    setStatus("discoverStatus", e instanceof NotGenuineError ? e.message : "Couldn't connect: " + e.message, "bad");
  }
});

// ── Send ────────────────────────────────────────────────────────────────────
el("sendBtn").addEventListener("click", async () => {
  if (!session) return;
  const v = validateNetworks(readRows());
  if (!v.ok) { setStatus("sendStatus", v.error, "bad"); return; }
  el("sendBtn").disabled = true;
  setStatus("sendStatus", "Sending…");
  let key = null;
  try {
    key = await loadProvisioningKey(el("privKey").value);
    if (key.publicKey !== doc.provisioning_key) {
      throw new Error("That provisioning key doesn't match this monitor (its key's fingerprint is " +
        fingerprintShort(keyFp) + ").");
    }
    const res = await sendWifi(session.transport, session.device, key.signingKey, v.networks);
    setStatus("sendStatus", res.ssids.length
      ? "WiFi updated on the device. Networks on the device: " + res.ssids.join(", ") + "."
      : "All WiFi removed from the device.", "ok");
    await recordChange(session.device.device_id);
  } catch (e) {
    setStatus("sendStatus", e.message, "bad");
  } finally {
    key = null;
    clearSecrets();
    el("sendBtn").disabled = false;
  }
});

// ── Change log (no values, ever) ────────────────────────────────────────────
async function recordChange(deviceId) {
  try {
    await fetch("/api/shipments/" + encodeURIComponent(shipmentId) + "/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "wifi_updated", device_id: deviceId }),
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
      li.textContent = "WiFi updated on device " + ev.device_id + " by " + ev.actor + " at " +
        (isNaN(when) ? ev.created_at : when.toLocaleString());
      ul.appendChild(li);
    }
  } catch { ul.textContent = ""; }
}

// ── Load the monitor ────────────────────────────────────────────────────────
(async () => {
  el("backLink").href = "/operator/shipment/" + encodeURIComponent(shipmentId);
  let s;
  try {
    const j = await (await fetch("/api/shipments/get?id=" + encodeURIComponent(shipmentId), { cache: "no-store" })).json();
    if (!j.ok) return fail(j.error || "Monitor not found.");
    s = j.shipment;
    doc = s.config_json ? JSON.parse(s.config_json) : null;
  } catch { return fail("Couldn't load this monitor."); }
  if (s.type !== "long_term_monitoring") return fail("WiFi setup is for long term monitors. Shipment devices have no WiFi setup.");
  if (!doc || !doc.provisioning_key) {
    return fail("This monitor was created before provisioning keys existed, so WiFi can't be set from here.");
  }
  el("monitorName").textContent = doc.name + " · " + doc.deployment_location;
  try { keyFp = await keyFingerprint(doc.provisioning_key); } catch { return fail("This monitor's provisioning key is damaged."); }
  el("keyFp").textContent = fingerprintShort(keyFp);
  renderLocked();
  syncAdd();
  loadLog();
  el("app").hidden = false;

  if (!navigator.bluetooth) {
    setStatus("discoverStatus", "Use Chrome or Edge on a laptop to set up WiFi.", "bad");
    return;
  }
  if (!MOCK) {
    setStatus("discoverStatus", "Bluetooth setup needs device firmware support, which is coming soon.");
    return;
  }
  el("mockNote").hidden = false;
  el("discoverBtn").disabled = false;
})();
