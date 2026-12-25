"""The world's picture and the account's profile picture."""

from __future__ import annotations

from homeassistant.components.image import ImageEntity
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from .coordinator import VrcxConfigEntry, VrcxCoordinator
from .entity import VrcxEntity

# Key, the block of the presence data, and the field holding the address.
IMAGES = (("world_image", "world", "imageUrl"), ("avatar_image", "user", "profilePictureUrl"))


async def async_setup_entry(
    hass: HomeAssistant, entry: VrcxConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    """Add the images."""
    async_add_entities(VrcxImage(hass, entry.runtime_data, *image) for image in IMAGES)


class VrcxImage(VrcxEntity, ImageEntity):
    """A picture VRChat hosts; Home Assistant fetches and serves it."""

    def __init__(
        self, hass: HomeAssistant, coordinator: VrcxCoordinator, key: str, block: str, field: str
    ) -> None:
        """Start with the current address."""
        VrcxEntity.__init__(self, coordinator, key)
        ImageEntity.__init__(self, hass)
        self._block = block
        self._field = field
        self._show(self.part(block).get(field))

    def _show(self, url: str | None) -> None:
        self._attr_image_url = url
        self._attr_image_last_updated = dt_util.utcnow() if url else None
        self._cached_image = None

    @property
    def available(self) -> bool:
        """There is nothing to show without an address."""
        return super().available and self._attr_image_url is not None

    @callback
    def _handle_coordinator_update(self) -> None:
        url = self.part(self._block).get(self._field)
        if url != self._attr_image_url:
            self._show(url)
        super()._handle_coordinator_update()
