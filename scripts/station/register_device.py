#!/usr/bin/env python3
"""Register a provisioned device with April Gate. Reference for provision.py.

    POST https://aprilgatehq.com/api/devices/identity

Signed by April Gate's provisioning authority (the Solana keypair whose public
key is `provisioning_authority` in the device_registry Config account). No
shared secret. Spec: coldchain-web docs/DEVICE_REGISTRATION.md.

No third-party dependencies, to match provision.py: Ed25519 signing is the
RFC 8032 reference algorithm below (one signature per device, so speed is
irrelevant).

Use from provision.py:

    from register_device import register_device
    register_device(identity_line, attestation_pub_hex, keypair_path, replace=True)

Or standalone:

    ./register_device.py --identity "AG-IDENTITY serial=… device_id=… identity_pub=…" \
        --device-key <attestation pubkey hex> [--keypair ~/.config/solana/id.json] \
        [--replace] [--url https://aprilgatehq.com]

`replace` is for testing only (erase-flashed hand-built boards). It goes away
before production manufacturing.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

DEFAULT_URL = "https://aprilgatehq.com"
DOMAIN = "AG-REGISTER-V1"

# ── Ed25519 signing (RFC 8032 §5.1, reference implementation) ──────────────
_p = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
_d = -121665 * pow(121666, _p - 2, _p) % _p
_I = pow(2, (_p - 1) // 4, _p)


def _xrecover(y: int) -> int:
    xx = (y * y - 1) * pow(_d * y * y + 1, _p - 2, _p)
    x = pow(xx, (_p + 3) // 8, _p)
    if (x * x - xx) % _p:
        x = x * _I % _p
    return _p - x if x % 2 else x


_By = 4 * pow(5, _p - 2, _p) % _p
_B = (_xrecover(_By), _By, 1, _xrecover(_By) * _By % _p)


def _add(P, Q):
    x1, y1, z1, t1 = P
    x2, y2, z2, t2 = Q
    a = (y1 - x1) * (y2 - x2) % _p
    b = (y1 + x1) * (y2 + x2) % _p
    c = 2 * t1 * t2 * _d % _p
    dd = 2 * z1 * z2 % _p
    e, f, g, h = b - a, dd - c, dd + c, b + a
    return (e * f % _p, g * h % _p, f * g % _p, e * h % _p)


def _mul(s: int, P):
    Q = (0, 1, 1, 0)
    while s:
        if s & 1:
            Q = _add(Q, P)
        P = _add(P, P)
        s >>= 1
    return Q


def _encode(P) -> bytes:
    x, y, z, _ = P
    zi = pow(z, _p - 2, _p)
    x, y = x * zi % _p, y * zi % _p
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def ed25519_sign(seed: bytes, msg: bytes) -> tuple[bytes, bytes]:
    """Return (public_key, signature) for a 32-byte secret seed."""
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    pub = _encode(_mul(a, _B))
    r = int.from_bytes(hashlib.sha512(h[32:] + msg).digest(), "little") % _L
    R = _encode(_mul(r, _B))
    k = int.from_bytes(hashlib.sha512(R + pub + msg).digest(), "little") % _L
    S = (r + k * a) % _L
    return pub, R + S.to_bytes(32, "little")


# ── Registration ───────────────────────────────────────────────────────────
def parse_identity_line(line: str) -> dict:
    """Fields of the device's boot line `AG-IDENTITY serial=… device_id=… identity_pub=…`."""
    if "AG-IDENTITY" not in line:
        raise ValueError("not an AG-IDENTITY line")
    f = dict(re.findall(r"(\w+)=(\S+)", line.split("AG-IDENTITY", 1)[1]))
    for k in ("serial", "device_id", "identity_pub"):
        if k not in f:
            raise ValueError(f"AG-IDENTITY line has no {k}")
    return {"serial": f["serial"].lower(), "device_id": f["device_id"], "identity_pub": f["identity_pub"]}


def registration_message(serial, device_id, identity_pub, device_key, ts, replace) -> bytes:
    parts = [DOMAIN, serial, device_id, identity_pub, device_key, ts, "1" if replace else "0"]
    return "\0".join(parts).encode()


def register_device(identity_line: str, device_key_hex: str, keypair_path: str,
                    replace: bool = False, url: str = DEFAULT_URL) -> dict:
    """POST the registration. Returns the server's JSON; raises RuntimeError on failure."""
    ident = parse_identity_line(identity_line)
    device_key = device_key_hex.strip().lower().removeprefix("0x")
    if not re.fullmatch(r"[0-9a-f]{64}", device_key):
        raise ValueError("device key must be 32 bytes of hex (the boot log's attestation pubkey)")
    with open(keypair_path) as fh:
        secret = bytes(json.load(fh))  # Solana CLI keypair: 64 bytes, seed first
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    msg = registration_message(ident["serial"], ident["device_id"], ident["identity_pub"],
                               device_key, ts, replace)
    pub, sig = ed25519_sign(secret[:32], msg)
    if pub != secret[32:64]:
        raise ValueError("keypair file is inconsistent (public half doesn't match the seed)")
    body = {**ident, "device_key": device_key, "ts": ts, "replace": replace, "signature": sig.hex()}
    req = urllib.request.Request(
        url.rstrip("/") + "/api/devices/identity",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "aprilgate-station/1"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.load(resp)
    except urllib.error.HTTPError as e:
        try:
            detail = json.load(e).get("error", "")
        except Exception:
            detail = ""
        raise RuntimeError(f"registration failed ({e.code}): {detail}") from None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--identity", required=True, help='the whole "AG-IDENTITY …" boot line')
    ap.add_argument("--device-key", required=True, help="the boot log's attestation pubkey (hex)")
    ap.add_argument("--keypair", default="~/.config/solana/id.json",
                    help="provisioning authority keypair (Solana CLI JSON)")
    ap.add_argument("--replace", action="store_true", help="TESTING ONLY: overwrite different keys")
    ap.add_argument("--url", default=DEFAULT_URL)
    a = ap.parse_args()
    import os
    try:
        out = register_device(a.identity, a.device_key, os.path.expanduser(a.keypair), a.replace, a.url)
    except (ValueError, RuntimeError, OSError) as e:
        print(f"✗ {e}", file=sys.stderr)
        return 1
    print(f"✓ {out.get('status')} {out.get('serial')} {out.get('name', '')}".rstrip())
    return 0


if __name__ == "__main__":
    sys.exit(main())
