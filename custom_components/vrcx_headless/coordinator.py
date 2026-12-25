"""Holds the latest presence, pushed by the server."""

from __future__ import annotations

import asyncio
import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .api import Presence, VrcxAuthError, VrcxClient, VrcxError
from .const import DOMAIN, RECONNECT_MAX, RECONNECT_MIN

_LOGGER = logging.getLogger(__name__)

type VrcxConfigEntry = ConfigEntry[VrcxCoordinator]


class VrcxCoordinator(DataUpdateCoordinator[Presence]):
    """Follows the presence stream. Entities are unavailable while it is down."""

    config_entry: VrcxConfigEntry

    def __init__(self, hass: HomeAssistant, entry: VrcxConfigEntry, client: VrcxClient) -> None:
        """Set up without an update interval: the server pushes."""
        super().__init__(hass, _LOGGER, config_entry=entry, name=DOMAIN)
        self.client = client

    async def _async_update_data(self) -> Presence:
        """Fetch once, for setup and for a manual refresh."""
        try:
            return await self.client.presence()
        except VrcxAuthError as err:
            raise ConfigEntryAuthFailed(str(err)) from err
        except VrcxError as err:
            raise UpdateFailed(str(err)) from err

    async def listen(self) -> None:
        """Keep a stream open, reconnecting until the entry unloads or the key is refused."""
        delay = RECONNECT_MIN
        while True:
            try:
                async for presence in self.client.stream():
                    delay = RECONNECT_MIN
                    self.async_set_updated_data(presence)
                error = VrcxError("The server closed the presence stream")
            except VrcxAuthError as err:
                self.async_set_update_error(err)
                self.config_entry.async_start_reauth(self.hass)
                return
            except VrcxError as err:
                error = err
            self.async_set_update_error(error)
            await asyncio.sleep(delay)
            delay = min(delay * 2, RECONNECT_MAX)
