"""The status, to read and to change."""

from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import STATUSES
from .coordinator import VrcxConfigEntry
from .entity import VrcxEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: VrcxConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    """Add the status picker."""
    async_add_entities([VrcxStatusSelect(entry.runtime_data, "status")])


class VrcxStatusSelect(VrcxEntity, SelectEntity):
    """Join me, Online, Ask me or Do not disturb."""

    _attr_options = list(STATUSES.values())

    @property
    def current_option(self) -> str | None:
        """The status the server last reported."""
        return STATUSES.get(self.part("user").get("status"))

    async def async_select_option(self, option: str) -> None:
        """Change the status."""
        await self.set_status(
            {"status": next(name for name, value in STATUSES.items() if value == option)}
        )
