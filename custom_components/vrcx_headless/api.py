"""Client for the presence routes of the VRCX-Headless external API."""

from __future__ import annotations

from collections.abc import AsyncIterator
import json
from typing import Any

import aiohttp

from .const import (
    CONNECT_TIMEOUT,
    PRESENCE_PATH,
    STATUS_PATH,
    STREAM_PATH,
    STREAM_READ_TIMEOUT,
)

type Presence = dict[str, Any]


class VrcxError(Exception):
    """The server could not be reached or gave an unusable answer."""

    reason = "cannot_connect"


class VrcxAuthError(VrcxError):
    """The server refused the API key."""

    reason = "invalid_auth"


class VrcxScopeError(VrcxAuthError):
    """The API key is valid but may not read presence."""

    reason = "missing_scope"


class VrcxApiDisabledError(VrcxError):
    """The server has no presence routes: the API is off or the server is too old."""

    reason = "api_disabled"


# Why a status change failed, by the server's answer.
WRITE_ERRORS = {
    401: "invalid_auth",
    403: "missing_write_scope",
    404: "server_too_old",
    409: "not_signed_in",
    429: "rate_limited",
    502: "vrchat_refused",
}


class VrcxWriteError(VrcxError):
    """A status change did not happen."""

    def __init__(self, reason: str) -> None:
        """Keep the reason, which names a translation."""
        super().__init__(reason)
        self.reason = reason


def _raise_for_status(response: aiohttp.ClientResponse) -> None:
    errors = {401: VrcxAuthError, 403: VrcxScopeError, 404: VrcxApiDisabledError}
    if error := errors.get(response.status):
        raise error(f"The server answered {response.status}")
    if response.status != 200:
        raise VrcxError(f"The server answered {response.status}")


def _check(presence: Any) -> Presence:
    if not isinstance(presence, dict) or presence.get("version") != 1:
        raise VrcxError("The server sent presence data this integration does not understand")
    return presence


class VrcxClient:
    """One server and one API key."""

    def __init__(self, session: aiohttp.ClientSession, url: str, api_key: str) -> None:
        """Keep what the requests need."""
        self._session = session
        self._url = url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {api_key}"}

    async def presence(self) -> Presence:
        """Ask for the current presence."""
        timeout = aiohttp.ClientTimeout(total=CONNECT_TIMEOUT)
        try:
            async with self._session.get(
                self._url + PRESENCE_PATH, headers=self._headers, timeout=timeout
            ) as response:
                _raise_for_status(response)
                body = await response.json()
            return _check(body["presence"])
        except (aiohttp.ClientError, TimeoutError, ValueError, KeyError, TypeError) as err:
            raise VrcxError(f"Could not read presence: {err}") from err

    async def set_status(self, change: dict[str, str]) -> None:
        """Change the status, the status text, or both."""
        timeout = aiohttp.ClientTimeout(total=CONNECT_TIMEOUT)
        try:
            async with self._session.put(
                self._url + STATUS_PATH, headers=self._headers, json=change, timeout=timeout
            ) as response:
                if response.status != 200:
                    raise VrcxWriteError(WRITE_ERRORS.get(response.status, "cannot_connect"))
        except (aiohttp.ClientError, TimeoutError) as err:
            raise VrcxWriteError("cannot_connect") from err

    async def stream(self) -> AsyncIterator[Presence]:
        """Yield the current presence, then each change, until the stream ends."""
        timeout = aiohttp.ClientTimeout(
            total=None, sock_connect=CONNECT_TIMEOUT, sock_read=STREAM_READ_TIMEOUT
        )
        try:
            async with self._session.get(
                self._url + STREAM_PATH, headers=self._headers, timeout=timeout
            ) as response:
                _raise_for_status(response)
                async for line in response.content:
                    if line.startswith(b"data: "):
                        yield _check(json.loads(line[6:]))
        except (aiohttp.ClientError, TimeoutError, ValueError) as err:
            raise VrcxError(f"The presence stream failed: {err}") from err
