"""What every entity shares."""

from __future__ import annotations

from typing import Any

from homeassistant.const import CONF_URL
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import DOMAIN
from .coordinator import VrcxCoordinator


class VrcxEntity(CoordinatorEntity[VrcxCoordinator]):
    """An aspect of one account's presence."""

    _attr_has_entity_name = True

    def __init__(self, coordinator: VrcxCoordinator, key: str) -> None:
        """Belong to the account's device."""
        super().__init__(coordinator)
        entry = coordinator.config_entry
        self._attr_translation_key = key
        self._attr_unique_id = f"{entry.unique_id}_{key}"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.unique_id)},
            name="VRChat",
            manufacturer="VRCX-Headless",
            entry_type=DeviceEntryType.SERVICE,
            configuration_url=entry.data[CONF_URL],
        )

    def part(self, name: str) -> dict[str, Any]:
        """A block of the presence data, empty where the server sent null."""
        return self.coordinator.data.get(name) or {}
