# Device registration

How the provisioning station registers a device's keys with April Gate, so the
portal can later recognise it over Bluetooth as genuine. Implementation:
`functions/api/devices/identity.js`. Station client (Python, no third-party
dependencies): `coldchain-firmware/scripts/provisioning/register_device.py`. If this document and the
code disagree, the code wins; fix the document.

## When

Once per device, at the station, right after provisioning: the device reboots,
prints its keys on the serial console, and the station posts them here.

```
AG-IDENTITY serial=288485385fc8 device_id=lilygo-gw-01 identity_pub=<b64url>
... attestation pubkey: <64 hex chars>
```

## Endpoint

```
POST https://aprilgatehq.com/api/devices/identity
Content-Type: application/json
```

The same endpoint also answers on `https://aprilgate.tech` (the primary domain since December 2026). `aprilgatehq.com/api/*` keeps working and is never redirected, because devices don't follow redirects on POST. New firmware can use either domain.


```json
{
  "serial": "288485385fc8",
  "device_id": "lilygo-gw-01",
  "identity_pub": "<b64url, from the AG-IDENTITY line>",
  "device_key": "<attestation pubkey, 64 lowercase hex chars>",
  "ts": "2026-12-13T03:10:00Z",
  "replace": false,
  "signature": "<128 lowercase hex chars>"
}
```

| Field | Format | Source |
|---|---|---|
| `serial` | lowercase hex | `AG-IDENTITY serial=` |
| `device_id` | `[A-Za-z0-9_.:-]`, ≤64 chars | `AG-IDENTITY device_id=` |
| `identity_pub` | base64url, a 65-byte uncompressed P-256 point | `AG-IDENTITY identity_pub=` |
| `device_key` | 32 bytes, lowercase hex | boot log `attestation pubkey:` (the device's Ed25519 chain key) |
| `ts` | ISO-8601 UTC, `YYYY-MM-DDTHH:MM:SSZ` | the station's clock; must be within 5 minutes of the server's |
| `replace` | boolean | see [Replacing keys](#replacing-keys) |
| `signature` | 64 bytes, lowercase hex | below |

## Who may register

Only April Gate's **provisioning authority**: the Solana keypair whose public key
is `provisioning_authority` in the `device_registry` program's Config account
(PDA `["config"]`). The server reads it from the chain on every call. It is the
same key the program requires for `add_devices`, so there is no extra secret.
Today that is the Solana CLI's configured keypair (`solana address`).

`signature` is an Ed25519 signature by that key over these bytes, the fields
exactly as sent, joined with a zero byte:

```
"AG-REGISTER-V1" 0x00 serial 0x00 device_id 0x00 identity_pub 0x00 device_key 0x00 ts 0x00 ("1" if replace else "0")
```

A Solana CLI keypair file is a JSON array of 64 bytes: the first 32 are the
Ed25519 seed to sign with.

## Responses

| Status | Body | Meaning |
|---|---|---|
| 200 | `{"ok":true,"status":"registered","serial","name":"AG-5FC8"}` | New device. |
| 200 | `{"ok":true,"status":"unchanged","serial"}` | Already registered with these keys. Safe to re-run. |
| 200 | `{"ok":true,"status":"replaced","serial","name"}` | Keys overwritten (`replace: true`). |
| 400 | `{"ok":false,"error"}` | Malformed field, invalid P-256 point, or `ts` too far from server time. |
| 401 | `{"ok":false,"error"}` | Signature isn't from the provisioning authority. |
| 409 | `{"ok":false,"error"}` | Serial registered with different keys and `replace` not set. |
| 503 | `{"ok":false,"error"}` | Couldn't read the authority from Solana. Retry. |

## Replacing keys

An erase-flash gives a board new keys. While we test with hand-built boards,
`replace: true` (signed in, so it can't be added in transit) overwrites them.
**This is for testing only and will be removed before production
manufacturing**: a changed key on a shipped device is what a clone or swap
looks like.

## Using it from provision.py

```python
from register_device import register_device

result = register_device(
    identity_line,          # the whole AG-IDENTITY line from the serial console
    attestation_pub_hex,    # from "attestation pubkey: …"
    keypair_path,           # the provisioning authority keypair (Solana CLI config)
    replace=True,           # testing only
)
print(result["status"], result.get("name"))
```

Standalone:

```bash
./scripts/provisioning/register_device.py \   # in coldchain-firmware
  --identity "AG-IDENTITY serial=… device_id=… identity_pub=…" \
  --device-key <attestation pubkey hex> \
  --keypair "$(solana config get | sed -n 's/^Keypair Path: *//p')" [--replace]
```
