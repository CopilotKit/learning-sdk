"""Capture tokens: ``v1.<payload>.<signature>``, the same format the npm server package mints.

The signature is an HMAC-SHA256 under a key derived from the Project key, so only the server that
minted a token can resume its Trajectory. A token minted here resumes in Node and back.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
from dataclasses import dataclass
from typing import Any

_PURPOSE = b"learning-sdk capture token v1"
_MAX_TOKEN_LENGTH = 8192
_DIGEST = re.compile(r"[A-Za-z0-9_-]{43}")


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _unb64url(text: str) -> bytes:
    if not all(c.isalnum() or c in "-_" for c in text):
        raise ValueError("not base64url")
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


@dataclass(frozen=True)
class CaptureTokenPayload:
    join_token: str
    socket_url: str
    trajectory_id: str
    user: str
    issued_at: int
    expires_at: int
    setup_test_digest: str | None = None
    membership_digest: str | None = None

    def to_wire(self) -> dict[str, Any]:
        return {
            "joinToken": self.join_token,
            "socketUrl": self.socket_url,
            "trajectoryId": self.trajectory_id,
            **(
                {"setupTestDigest": self.setup_test_digest}
                if self.setup_test_digest is not None
                else {}
            ),
            **(
                {"membershipDigest": self.membership_digest}
                if self.membership_digest is not None
                else {}
            ),
            "user": self.user,
            "issuedAt": self.issued_at,
            "expiresAt": self.expires_at,
        }


def decode_capture_token(token: object) -> CaptureTokenPayload | None:
    """The payload of a well-formed token, without checking its signature."""
    if not isinstance(token, str) or len(token) > _MAX_TOKEN_LENGTH:
        return None
    parts = token.split(".")
    if len(parts) != 3 or parts[0] != "v1" or not parts[1] or not parts[2]:
        return None
    try:
        data = json.loads(_unb64url(parts[1]).decode("utf-8"))
        if not isinstance(data, dict):
            return None
        for key in ("setupTestDigest", "membershipDigest"):
            if key in data and (not isinstance(data[key], str) or not _DIGEST.fullmatch(data[key])):
                return None
        payload = CaptureTokenPayload(
            join_token=data["joinToken"],
            socket_url=data["socketUrl"],
            trajectory_id=data["trajectoryId"],
            user=data["user"],
            issued_at=data["issuedAt"],
            expires_at=data["expiresAt"],
            setup_test_digest=data.get("setupTestDigest"),
            membership_digest=data.get("membershipDigest"),
        )
    except (ValueError, KeyError, TypeError, UnicodeDecodeError):
        return None
    if not all(
        isinstance(value, str)
        for value in (
            payload.join_token,
            payload.socket_url,
            payload.trajectory_id,
            payload.user,
        )
    ) or not all(
        isinstance(value, int) and not isinstance(value, bool)
        for value in (payload.issued_at, payload.expires_at)
    ):
        return None
    return payload


class CaptureTokenSigner:
    def __init__(self, secret: str) -> None:
        self._key = hmac.new(secret.encode("utf-8"), _PURPOSE, hashlib.sha256).digest()

    def _mac(self, message: bytes) -> bytes:
        return hmac.new(self._key, message, hashlib.sha256).digest()

    def user_digest(self, user_id: str) -> str:
        return _b64url(self._mac(f"user:{user_id}".encode())[:16])

    def sign(self, payload: CaptureTokenPayload) -> str:
        body = _b64url(
            json.dumps(payload.to_wire(), separators=(",", ":"), ensure_ascii=False).encode()
        )
        return f"v1.{body}.{_b64url(self._mac(f'v1.{body}'.encode()))}"

    def verify(self, token: object, user_id: str) -> CaptureTokenPayload | None:
        """The payload of a token this signer minted for ``user_id``, or None for any other."""
        payload = decode_capture_token(token)
        if payload is None:
            return None
        _, body, signature = str(token).split(".")
        try:
            expected = _unb64url(signature)
        except ValueError:
            return None
        if not hmac.compare_digest(expected, self._mac(f"v1.{body}".encode())):
            return None
        if not hmac.compare_digest(payload.user.encode(), self.user_digest(user_id).encode()):
            return None
        return payload
