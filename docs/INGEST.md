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
  "timestamp": "2026-12-12T14:32:05Z",
  "temp_c_centi": 450,
  "sensor_ok": true,
  "gps": { "fix": true, "lat": 40.712776, "lon": -74.005974, "alt_m": 12.3,
           "hdop": 0.9, "sats": 8, "fix_time": "2026-12-12T14:31:50Z" }
}
```

| Field | Required | Type | Notes |
|---|---|---|---|
| `shipment_id` | **yes** | string, ≤120 chars | The base58 shipment PDA. Missing → 400. |
| `temp_c_centi` | yes, unless `sensor_ok` is `false` | integer | Hundredths of a degree Celsius: `450` = 4.50 °C. **Preferred.** |
| `temp_c` + `unit` | alternative to `temp_c_centi` | number + `"C"` or `"centi_C"` | See [Temperature](#temperature). |
| `sensor_ok` | no | boolean | `false` = the sensor read failed. The row is stored as a fault and no temperature is needed. |
| `device_serial` | strongly recommended | hex string, even length, ≤64 chars | Lowercase; a leading `0x` is allowed. Links the reading to its device. Invalid → stored as empty. |
| `device_id` | no | string, ≤120 chars | Human label, display only. |
| `proof_count` | no | integer | Non-integers are stored as empty. |
| `timestamp` | no | string, ≤40 chars | Device time of the reading, ISO-8601 UTC (`…Z`). Not validated. The server also records when it received the reading. |
| `gps` | no | object, ≤1 KB as JSON | See [GPS](#gps). |
| `v` | no | integer | Format version. Not read by the backend yet; send `1`. |

Any other field is ignored.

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

- Successful fix: `{ "fix": true, "lat", "lon", … }`. Optional extras such as
  `alt_m`, `hdop`, `sats` and `fix_time` are welcome.
- Failed fix: `{ "fix": false, "reason": "timeout" }`. Other reasons might be
  `"no_signal"` or `"modem_busy"`. A failed fix is data, not an error.
- No fix attempted: leave `gps` out.

`gps` is stored exactly as sent in `readings.gps_json` and is not validated. Any
value that isn't an object, or is over 1 KB, is dropped.

**GPS is private.** No page or API shows or returns it until the operator portal
is behind login. `test/ingest-gps.test.mjs` enforces this.

## Responses

| Status | Body | Device should |
|---|---|---|
| 200 | `{"ok":true}` | Done. |
| 200 | `{"ok":true,"warning":"…"}` | Done. Log the warning: the reading was stored but something needs fixing (unit missing, sensor fault). |
| 400 | `{"ok":false,"error":"…"}` | Not retry. The body is wrong: invalid JSON, missing `shipment_id`, missing temperature, both temperature fields, or an unknown unit. |
| 401 | `{"ok":false,"error":"Unauthorized."}` | Not retry. The ingest key is missing or wrong. |
| 500 | `{"ok":false,"error":"…"}` | Retry with backoff (storage error). |

## Local testing

```bash
echo 'INGEST_KEY=test-ingest-key' > .dev.vars     # gitignored
npx wrangler pages dev --port 8788
curl -X POST localhost:8788/api/ingest \
  -H 'X-Ingest-Key: test-ingest-key' -H 'content-type: application/json' \
  -d '{"v":1,"device_id":"test-01","device_serial":"288485385fc8","shipment_id":"ship-001","proof_count":42,"timestamp":"2026-12-12T14:32:05Z","temp_c_centi":450}'
```
