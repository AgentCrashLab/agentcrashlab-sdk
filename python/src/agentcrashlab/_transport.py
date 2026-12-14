"""The only HTTP the SDK does.

It sends requests only to the configured origin, never follows a redirect (``http.client`` does not, and a 3xx is surfaced as an unusable
answer so that no credential travels to another origin), never uses proxies or cookies, verifies TLS certificates, enforces ONE overall
deadline and a response size cap, and maps every failure to :class:`AclTransportError`, whose message names no URL and no header.
It makes exactly one network attempt per call: there is no retry here, and no hidden timer.
"""

from __future__ import annotations

import http.client
import socket
import ssl
import time
from dataclasses import dataclass

from ._url import Base
from .errors import AclConfigError, AclTransportError
from .version import SDK_NAME


@dataclass(frozen=True)
class RawResponse:
    status: int
    headers: dict[str, str]
    body: bytes


class Transport:
    __slots__ = ("_base", "_timeout", "_max_bytes", "_context")

    def __init__(self, base: Base, timeout_ms: int, max_response_bytes: int) -> None:
        self._base = base
        self._timeout = timeout_ms / 1000.0
        self._max_bytes = max_response_bytes
        self._context = ssl.create_default_context() if base.scheme == "https" else None

    def request(self, method: str, path: str, headers: dict[str, str], body: bytes | None = None) -> RawResponse:
        if not path.startswith("/") or any(ord(c) <= 0x20 or ord(c) == 0x7F for c in path) or "#" in path:
            raise AclConfigError("invalid_path", "Refused a request path that is not a plain path on the lab. Nothing was sent.")
        base = self._base
        deadline = time.monotonic() + self._timeout
        if base.scheme == "https":
            connection: http.client.HTTPConnection = http.client.HTTPSConnection(base.host, base.port, timeout=self._timeout, context=self._context)
        else:
            connection = http.client.HTTPConnection(base.host, base.port, timeout=self._timeout)
        # The user agent carries no version and nothing the customer declared: the local report never reaches the wire (I20).
        wire = {"accept": "application/json", "user-agent": SDK_NAME + "-python", "connection": "close", **headers}
        if body is not None:
            wire["content-length"] = str(len(body))
        try:
            connection.request(method, base.prefix + path, body=body, headers=wire)
            response = connection.getresponse()
            if 300 <= response.status < 400:
                raise AclTransportError("unexpected_redirect", True)
            declared = response.getheader("content-length")
            if declared is not None and declared.isdigit() and int(declared) > self._max_bytes:
                raise AclTransportError("response_too_large", True)
            chunks: list[bytes] = []
            total = 0
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AclTransportError("timeout", True)
                if connection.sock is not None:
                    connection.sock.settimeout(remaining)
                chunk = response.read1(65536)  # one socket read per turn: the deadline is re-checked between reads (OBS-PY-01)
                if not chunk:
                    break
                total += len(chunk)
                if total > self._max_bytes:
                    raise AclTransportError("response_too_large", True)
                chunks.append(chunk)
            return RawResponse(response.status, {k.lower(): v for k, v in response.getheaders()}, b"".join(chunks))
        except AclTransportError:
            raise
        except (socket.timeout, TimeoutError):
            raise AclTransportError("timeout", True) from None
        except (OSError, http.client.HTTPException, ssl.SSLError, ValueError):
            raise AclTransportError("network_error", True) from None
        finally:
            connection.close()
