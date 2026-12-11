"""Stdlib-only RFC 8439 ChaCha20-Poly1305 sealing for push notification payloads."""

from __future__ import annotations

import base64
import json
import re
import secrets
import struct
import time

_PUSH_KEY_RE = re.compile(r"^[A-Za-z0-9+/_-]{42,44}={0,2}$")
_PUSH_ENVELOPE_AAD = b"hermes-push-v1"
_PUSH_PAD_BLOCK = 256
_PUSH_MAX_PADDED_BYTES = 1536


def _decode_push_key(raw: object) -> bytes | None:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not _PUSH_KEY_RE.match(trimmed):
        return None
    try:
        normalized = trimmed.replace("-", "+").replace("_", "/")
        pad = (4 - (len(normalized) % 4)) % 4
        key = base64.b64decode(normalized + "=" * pad, validate=True)
        return key if len(key) == 32 else None
    except Exception:
        return None


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _rotl32(v: int, c: int) -> int:
    return ((v << c) & 0xFFFFFFFF) | (v >> (32 - c))


def _chacha20_block(key: bytes, counter: int, nonce: bytes) -> bytes:
    state = list(struct.unpack("<4I", b"expand 32-byte k"))
    state.extend(struct.unpack("<8I", key))
    state.append(counter & 0xFFFFFFFF)
    state.extend(struct.unpack("<3I", nonce))
    working = state[:]
    for _ in range(10):
        for a, b, c, d in (
            (0, 4, 8, 12),
            (1, 5, 9, 13),
            (2, 6, 10, 14),
            (3, 7, 11, 15),
            (0, 5, 10, 15),
            (1, 6, 11, 12),
            (2, 7, 8, 13),
            (3, 4, 9, 14),
        ):
            working[a] = (working[a] + working[b]) & 0xFFFFFFFF
            working[d] = _rotl32(working[d] ^ working[a], 16)
            working[c] = (working[c] + working[d]) & 0xFFFFFFFF
            working[b] = _rotl32(working[b] ^ working[c], 12)
            working[a] = (working[a] + working[b]) & 0xFFFFFFFF
            working[d] = _rotl32(working[d] ^ working[a], 8)
            working[c] = (working[c] + working[d]) & 0xFFFFFFFF
            working[b] = _rotl32(working[b] ^ working[c], 7)
    out = [(working[i] + state[i]) & 0xFFFFFFFF for i in range(16)]
    return struct.pack("<16I", *out)


def _chacha20_poly1305_seal(key: bytes, nonce: bytes, plaintext: bytes, aad: bytes) -> bytes:
    """RFC 8439 ChaCha20-Poly1305 AEAD seal using only the Python standard library."""
    if len(key) != 32 or len(nonce) != 12:
        raise ValueError("ChaCha20-Poly1305 requires a 32-byte key and 12-byte nonce")
    otk = _chacha20_block(key, 0, nonce)[:32]
    r = int.from_bytes(otk[:16], "little") & 0x0FFFFFFC0FFFFFFC0FFFFFFC0FFFFFFF
    s = int.from_bytes(otk[16:32], "little")
    p = (1 << 130) - 5

    ciphertext = bytearray(len(plaintext))
    counter = 1
    for offset in range(0, len(plaintext), 64):
        block = _chacha20_block(key, counter, nonce)
        counter += 1
        chunk = plaintext[offset : offset + 64]
        for i, byte in enumerate(chunk):
            ciphertext[offset + i] = byte ^ block[i]
    ct_bytes = bytes(ciphertext)

    aad_pad = b"\x00" * ((16 - (len(aad) % 16)) % 16)
    ct_pad = b"\x00" * ((16 - (len(ct_bytes) % 16)) % 16)
    mac_data = aad + aad_pad + ct_bytes + ct_pad + struct.pack("<QQ", len(aad), len(ct_bytes))

    acc = 0
    for offset in range(0, len(mac_data), 16):
        block = mac_data[offset : offset + 16]
        acc = ((acc + int.from_bytes(block + b"\x01", "little")) * r) % p
    tag = ((acc + s) & ((1 << 128) - 1)).to_bytes(16, "little")
    return ct_bytes + tag


def _seal_push_payload(
    push_key_b64: str,
    title: str,
    body: str,
    data_title: str | None = None,
) -> dict | None:
    """Seal notification title/body into a padded ChaCha20-Poly1305 envelope for NSE decryption."""
    key = _decode_push_key(push_key_b64)
    if key is None:
        return None
    payload: dict[str, object] = {
        "t": title[:120],
        "b": body[:240],
        "at": int(time.time()),
    }
    if data_title:
        payload["dt"] = data_title[:80]
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    framed_len = 2 + len(raw)
    if framed_len > _PUSH_MAX_PADDED_BYTES:
        return None
    padded_len = ((framed_len + _PUSH_PAD_BLOCK - 1) // _PUSH_PAD_BLOCK) * _PUSH_PAD_BLOCK
    padded = struct.pack(">H", len(raw)) + raw + (b"\x00" * (padded_len - framed_len))
    nonce = secrets.token_bytes(12)
    ct_and_tag = _chacha20_poly1305_seal(key, nonce, padded, _PUSH_ENVELOPE_AAD)
    return {"v": 1, "n": _b64url_encode(nonce), "c": _b64url_encode(ct_and_tag)}
