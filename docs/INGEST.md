# Device telemetry ingest

How a device sends temperature records to April Gate. The implementation is
`functions/api/ingest.js`. If this document and the code disagree, the code wins;
fix the document.

## Endpoint

```
POST https://aprilgatehq.com/api/ingest
Content-Type: application/json
X-Ingest-Key: <INGEST_KEY>
```

The same endpoint also answers on `https://aprilgate.tech` (the primary domain since December 2026). `aprilgatehq.com/api/*` keeps working and is never redirected, because devices don't follow redirects on POST. New firmware can use either domain.


One reading per request. `INGEST_KEY` is a shared secret set as a Cloudflare
Pages secret (`npx wrangler pages secret put INGEST_KEY`). It is never committed.

## Body

```json
{
  "v": 1,
  "device_id": "lilygo-gw-01",
  "device_serial": "288485385fc8",
  "shipment_id": "<base58 shipment PDA>",
  "proof_count": 42,
  "temp_c_centi": 450,
  "sensor_ok": true,
  "gps": { "fix": true, "lat": 40.712776, "lon": -74.005974, "sats": 7, "age_s": 0 }
}
```

| Field | Required | Type | Notes |
|---|---|---|---|
| `shipment_id` | **yes** | string, ≤120 chars | The base58 shipment PDA. Missing → 400. |
| `temp_c_centi` | yes, unless `sensor_ok` is `false` | integer | Hundredths of a degree Celsius: `450` = 4.50 °C. **Preferred.** Round when converting from a finer unit (e.g. milli-degrees); truncating biases every reading cold. |
| `temp_c` + `unit` | alternative to `temp_c_centi` | number + `"C"` or `"centi_C"` | See [Temperature](#temperature). |
| `sensor_ok` | no | boolean | `false` = the sensor read failed. The row is stored as a fault and no temperature is needed. |
| `device_serial` | strongly recommended | hex string, even length, ≤64 chars | Lowercase; a leading `0x` is allowed. Links the reading to its device. Invalid → stored as empty. |
| `device_id` | no | string, ≤120 chars | Human label, display only. |
| `proof_count` | no | integer | Non-integers are stored as empty. |
| `timestamp` | send once the clock is synced | string, ≤40 chars | When the reading was taken, ISO-8601 UTC (`…Z`). Not validated. See [Time](#time). |
| `gps` | no | object, ≤1 KB as JSON | See [GPS](#gps). Absent from `no-gps` builds. |
| `cell` | cellular readings only | object | Serving LTE cell at send time. See [Cell](#cell). Malformed → dropped, reading kept. |
| `boot` | no | object | `{ reset_reason, uptime_s }`. See [Boot](#boot). |
| `battery_pct`, `battery_mv`, `charging` | no | integer, integer, boolean | The uploading device's own battery, kept as its latest status (history: in the upload log only). 255 / 0 = unknown. |
| `usb_power`, `charge_hold`, `charge_starts_at`, `charge_rule`, `battery_temp_c` | no | see [Not charging](#not-charging) | Why a plugged-in device is not charging. Kept with the battery status. |
| `v` | no | integer | Format version. Not read by the backend yet; send `1`. |

Any other field is ignored.

## Time

`timestamp` must be when the reading was **taken**, not when it was sent. Otherwise
readings buffered during an outage would all land at reconnect time and the gap
would vanish from the record.

- The gateway (LILYGO T-SIM7080G-S3) has no battery-backed RTC. It sets its clock
  from SNTP over WiFi or from cellular network time, and resyncs whenever it's
  connected.
- Readings taken before the first sync since boot: stamp them with uptime, and
  once the clock syncs convert them to UTC (`sync_time − (uptime_at_sync −
  uptime_at_reading)`) before sending.
- Leave `timestamp` out only when the reading can't be dated (the device
  rebooted before any sync). The server then uses the time it received the reading.
- Long disconnected shipments (weeks at sea) will need an external
  temperature-compensated RTC (e.g. DS3231 or RV-3028-C7). Planned, not built.

## Temperature

The device must say which scale it uses. The backend never guesses. Every
accepted form is stored as degrees Celsius.

| Device sends | Stored as |
|---|---|
| `"temp_c_centi": 2537` | 25.37 °C |
| `"temp_c": 25.37, "unit": "C"` | 25.37 °C |
| `"temp_c": 2537, "unit": "centi_C"` | 25.37 °C |
| `"temp_c": 2537` with **no unit** (old firmware) | Stored as sent and flagged as the old format (read later as hundredths). The reply carries a warning. |

- Never send both `temp_c_centi` and `temp_c` → 400.
- An unknown `unit` → 400.
- A value outside −80..150 °C is treated as a failed read (old firmware sent
  −1000 °C on failure) and stored as a sensor fault, with a warning.

## Sensor faults

Send `"sensor_ok": false` with no temperature. The row is kept: a gap in a
cold-chain record is evidence, and the backend never fills it in.

## GPS

Three states:

- Fix: `{ "fix": true, "lat", "lon", "sats", "age_s" }`. `age_s` is how many
  seconds old the fix is (0 = taken for this reading; more = a cached fix). It is
  used instead of an absolute fix time because the device has no RTC. Optional
  extras such as `alt_m` and `hdop` are welcome.
- Fix attempted but failed: `{ "fix": false, "reason": "no_fix" }`. Other
  reasons might be `"timeout"` or `"modem_busy"`. A failed fix is data, not an
  error.
- No fix attempted: leave `gps` out.

`gps` is stored exactly as sent in `readings.gps_json` and is not validated. Any
value that isn't an object, or is over 1 KB, is dropped.

**GPS is private.** No page or API shows or returns it. The dashboard no longer
shows a GPS location: devices are moving to cell-tower position (below).
`test/ingest-gps.test.mjs` enforces this.

## Cell

The serving LTE cell when the reading was **sent** over cellular. An identity,
not coordinates.

```json
"cell": { "rat": "LTE CAT-M1", "mcc": 310, "mnc": 410, "tac": 18971, "cell_id": 12345678, "rsrp": -95 }
```

| Field | Rule |
|---|---|
| `rat` | `"LTE CAT-M1"` or `"LTE NB-IOT"`, ≤24 chars, optional. |
| `mcc` | Integer 1–999 (mobile country code; 310–316 = USA). |
| `mnc` | Integer 0–999 (carrier). |
| `tac` | Integer 0–65535 (LTE tracking area code). |
| `cell_id` | Integer 1–268435455 (28-bit E-UTRAN cell id; eNodeB = `cell_id >> 8`). |
| `rsrp` | Integer −160–0 dBm, optional; leave out when unknown. |

- Present only on readings sent over cellular. Absent = sent over WiFi, or a
  backlogged reading sent later (never stamped with a cell it wasn't taken in).
- Never a placeholder: leave `cell` out rather than send zeros.
- A malformed `cell` is dropped, never a 400; the reading is stored.
- The cell is the shipment's location, not the reading's: it goes to the
  shipment's location trail, `shipment_locations`
  (`schema/shipment_locations.sql`), never to `readings`. One row per stretch
  on the same cell (first seen, last seen, samples), so the rows in order are
  the route. No route alerts yet: the trail is kept and the latest position
  is shown.
- Private like GPS: never returned with readings, never on Verify, never in
  verdicts or evidence (a backend-resolved position is not device-attested).
- The server looks each cell up once in OpenCelliD (secret `OPENCELLID_KEY`),
  after the response, and caches it in `cell_locations`
  (`schema/shipment_locations.sql`); a miss is retried after 3 days. The dashboard
  shows admin/operator/staff (never the viewer role) "Near a cell tower, within
  N km" and a small map circle, credited to OpenStreetMap and OpenCelliD
  (CC BY-SA 4.0).

## Boot

`{ "reset_reason": "brownout", "uptime_s": 49210 }`: why the board last started
and how long ago. Stored verbatim in `readings.boot_json` when `reset_reason`
is a non-empty string (≤32 chars) and `uptime_s` a non-negative integer;
otherwise dropped, the reading kept.

`reset_reason`: `power_on`, `brownout`, `panic`, `software`, `usb`,
`power_glitch`, `task_watchdog`, `interrupt_watchdog`, `other_watchdog`,
`deep_sleep`, `external_pin`, `cpu_lockup`, `jtag`, `sdio`, `efuse`, `unknown`.

The dashboard's records table marks a reading "restarted: <reason>" when its
`uptime_s` is shorter than the gap since that device's previous reading
(`deep_sleep` wakes are routine and never marked).

## Battery status

Optional `device_status` array: one entry for each device that reported **this
round**, the gateway included. Dashboard status only, never on-chain or in
compliance.

```json
"device_status": [
  { "device_serial": "288485385e74", "battery_pct": 64, "battery_mv": 3870, "charging": false, "status_at": 1798000000 }
]
```

| Field | Rule |
|---|---|
| `device_serial` | Lowercase hex, as `device_serial` on readings. |
| `battery_pct` | Integer 0–100. Leave out when unknown (never 255). |
| `battery_mv` | Integer 0–6000. Leave out when unknown (never 0). |
| `charging` | `true` / `false`. Leave out when unknown. |
| `status_at` | Unix seconds the device measured it (the round time). At most 5 minutes ahead of the server clock. |

- An entry needs at least one battery field.
- The latest value per device and shipment drives the dashboard
  (`device_status`); an entry older than the stored one doesn't replace it.
- Battery history is not kept in its own table: it is internal analytics,
  and every upload is in the upload log (below) exactly as sent.
- An entry is accepted only for a device that already has readings on this
  shipment (send the reading before, or in the same upload as, its status).
- An invalid entry is dropped and logged; the reading and the other entries
  are still stored. The response then carries
  `"device_status": {"accepted": n, "dropped": m}`.

## Not charging

Optional, with the battery fields (top level, and on `device_status` entries).
Display only: the dashboard shows "not charging" with a tooltip when the latest
status has `usb_power: true` and `charging: false`. Never an alert, never in
compliance, verdicts or excursions. Older firmware sends none of these.

```json
"usb_power": true, "charging": false, "charge_hold": "probe_warming",
"charge_starts_at": "2027-01-02T18:35:00Z", "charge_rule": "probe", "battery_temp_c": 4.1
```

| Field | Rule |
|---|---|
| `usb_power` | `true` / `false`: USB-C power present. |
| `charge_hold` | Why it is not charging: `cell_cold`, `cell_too_cold`, `cell_hot`, `probe_warming`, `probe_cold`, `probe_no_reading`, `full`, `other`. An unknown code shows a generic message. |
| `charge_starts_at` | ISO-8601 UTC, with `probe_warming` only: when charging is expected to start. |
| `charge_rule` | `cell`, `cell_too_cold` (battery thermistor) or `probe` (temperature probe). |
| `battery_temp_c` | The battery's own temperature, °C. Absent when its thermistor can't read it. |

A malformed field is dropped on its own; the rest of the status is kept.
`battery_ntc_mv` is diagnostic: in the upload log only.
Storage: schema/device_status_charge.sql (latest value only).

## Battery critical

At **5 % battery or less** the gateway sends one last reading with
`"battery_critical": true`, then stops reporting (no readings, proofs,
cellular or WiFi) until it is charged back to **10 % or more**. The first
reading after that leaves the field out.

```json
{ "device_serial": "288485385e74", "temp_c": -18.2, "unit": "C", "battery_pct": 5, "battery_critical": true }
```

- Only a JSON `true` counts. Anything else (`"yes"`, `1`, `false`, absent)
  means "not critical" and is never a 400.
- Stored as `readings.battery_critical` (1, else NULL;
  `schema/readings_battery_critical.sql`).
- **Long-term monitors** (can be charged): while a device's **latest**
  reading carries it, the dashboard shows "Battery critically low" with the
  time of that reading, and treats the device's silence as a pause, not an
  outage. A newer reading clears it.
- **Shipments** (nobody can charge them on the way): the firmware never sends
  the flag; the device keeps reporting to the last breath. The dashboard shows
  no battery alert and never treats the device as paused: the colour-coded
  battery (below 10 %) and the last-reading time show a dying device. The web
  holds no battery threshold of its own.
- Not on-chain, not in the config, never on the Verify page. On chain the
  paused period shows as rounds without this device.

## Upload log

Every authenticated upload is kept exactly as received in `ingest_log`
(`schema/ingest_log.sql`), with the HTTP status returned, accepted or
rejected: for our own troubleshooting and analytics. Internal only: no page or
API reads it (it holds everything, location included). Nothing is deleted
automatically; archive old rows by hand. Unauthenticated requests are not logged.

## Responses

| Status | Body | Device should |
|---|---|---|
| 200 | `{"ok":true}` | Done. |
| 200 | `{"ok":true,"warning":"…"}` | Done. Log the warning: the reading was stored but something needs fixing (unit missing, sensor fault). |
| 200 | `{"ok":true,"device_status":{"accepted":n,"dropped":m}}` | Done. If `dropped` > 0, log it: some battery entries were invalid or for a device with no readings on this shipment. |
| 400 | `{"ok":false,"error":"…"}` | Not retry. The body is wrong: invalid JSON, missing `shipment_id`, missing temperature, both temperature fields, or an unknown unit. |
| 401 | `{"ok":false,"error":"Unauthorized."}` | Not retry. The ingest key is missing or wrong. |
| 500 | `{"ok":false,"error":"…"}` | Retry with backoff (storage error). |

## Local testing

```bash
echo 'INGEST_KEY=test-ingest-key' > .dev.vars     # gitignored
npx wrangler pages dev --port 8788
curl -X POST localhost:8788/api/ingest \
  -H 'X-Ingest-Key: test-ingest-key' -H 'content-type: application/json' \
  -d '{"v":1,"device_id":"test-01","device_serial":"288485385fc8","shipment_id":"ship-001","proof_count":42,"temp_c_centi":450}'
```
