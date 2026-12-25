"""The custom status text, to read and to change."""

from __future__ import annotations

from homeassistant.components.text import TextEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import VrcxConfigEntry
from .entity import VrcxEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: VrcxConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    """Add the status text."""
    async_add_entities([VrcxStatusText(entry.runtime_data, "status_text")])


class VrcxStatusText(VrcxEntity, TextEntity):
    """What the account says next to its status."""

    # VRChat's limit.
    _attr_native_max = 32

    @property
    def native_value(self) -> str | None:
        """The text the server last reported."""
        return self.part("user").get("statusDescription")

    async def async_set_value(self, value: str) -> None:
        """Change the text."""
        await self.set_status({"statusDescription": value})
