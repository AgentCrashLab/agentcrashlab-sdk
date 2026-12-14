"""Validation of the lab's address and of the identifiers the lab hands out. Nothing here touches the network."""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from .errors import AclConfigError

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_ACTIONS_PATH = re.compile(r"^/api/simulations/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/actions$")
_PATH_PREFIX = re.compile(r"^[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$")


@dataclass(frozen=True)
class Base:
    scheme: str
    host: str
    port: int
    prefix: str

    @property
    def origin(self) -> str:
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{self.scheme}://{host}:{self.port}"


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def validate_base_url(raw: Any, *, allow_insecure_loopback: bool = True) -> Base:
    """Accepts https URLs, and http URLs only on a loopback host. Refuses credentials in the URL, a query or a fragment."""
    if not isinstance(raw, str) or not raw or len(raw) > 2048 or any(ord(c) <= 0x20 or ord(c) == 0x7F for c in raw):
        raise AclConfigError("invalid_base_url", "base_url must be a URL string without spaces or control characters.")
    try:
        parts = urlsplit(raw)
        port = parts.port
        host = parts.hostname
    except ValueError:
        raise AclConfigError("invalid_base_url", "base_url is not a valid URL.") from None
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise AclConfigError("credentials_in_url", "base_url must not contain credentials.")
    if parts.query or parts.fragment or "?" in raw or "#" in raw or ";" in parts.path:
        raise AclConfigError("invalid_base_url", "base_url must not have a query or a fragment.")
    if not host:
        raise AclConfigError("invalid_base_url", "base_url has no host.")
    if parts.scheme == "https":
        pass
    elif parts.scheme == "http":
        if allow_insecure_loopback is False or not _is_loopback(host):
            raise AclConfigError("insecure_transport", "Plain http is allowed only on a loopback address (127.0.0.0/8, ::1, localhost). Use https.")
    else:
        raise AclConfigError("invalid_base_url", "base_url must be http(s).")
    prefix = parts.path.rstrip("/")
    if not _PATH_PREFIX.match(prefix):
        raise AclConfigError("invalid_base_url", "base_url has characters that are not allowed in a path.")
    return Base(parts.scheme, host.lower(), port or (443 if parts.scheme == "https" else 80), prefix)


def resolve_actions_path(actions_path: Any) -> str:
    """The lab only ever sends a path on its own origin: the actions route of a run. Anything else is refused before any request."""
    if not isinstance(actions_path, str) or not _ACTIONS_PATH.match(actions_path):
        raise AclConfigError("invalid_actions_path", "The lab sent an actions path that is not a path on its own origin. Nothing was sent.")
    return actions_path


def assert_uuid(value: Any, name: str) -> str:
    if not isinstance(value, str) or not _UUID.match(value):
        raise AclConfigError("invalid_id", f"{name} must be a UUID.")
    return value
