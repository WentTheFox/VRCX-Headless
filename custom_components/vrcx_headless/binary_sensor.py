"""Whether the account is in a world."""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import VrcxConfigEntry
from .entity import VrcxEntity


async def async_setup_entry(
    hass: HomeAssistant, entry: VrcxConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    """Add the sensor."""
    async_add_entities([VrcxInWorld(entry.runtime_data, "in_world")])


class VrcxInWorld(VrcxEntity, BinarySensorEntity):
    """On while the account is in any world."""

    @property
    def is_on(self) -> bool:
        """Whether the server reports a world."""
        return self.coordinator.data.get("state") == "in_world"
