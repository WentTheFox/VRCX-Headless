"""Sensors for the world, the instance and the account's status."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.util import dt as dt_util

from .const import STATUSES
from .coordinator import VrcxConfigEntry, VrcxCoordinator
from .entity import VrcxEntity

INSTANCE_TYPES = {
    "public": "public",
    "invite": "invite",
    "invite+": "invite_plus",
    "friends": "friends",
    "friends+": "friends_plus",
    "group": "group",
    "groupPublic": "group_public",
    "groupPlus": "group_plus",
}


@dataclass(frozen=True, kw_only=True)
class VrcxSensorDescription(SensorEntityDescription):
    """How to read a sensor out of the presence data."""

    value: Callable[[VrcxEntity], Any]
    attributes: Callable[[VrcxEntity], Mapping[str, Any]] | None = None


def _world_attributes(entity: VrcxEntity) -> Mapping[str, Any]:
    world = entity.part("world")
    return {
        "world_id": world.get("id"),
        "author": world.get("author"),
        "description": world.get("description"),
        "capacity": world.get("capacity"),
        "recommended_capacity": world.get("recommendedCapacity"),
        "release_status": world.get("releaseStatus"),
        "image_url": world.get("imageUrl"),
        "thumbnail_url": world.get("thumbnailUrl"),
    }


def _instance_attributes(entity: VrcxEntity) -> Mapping[str, Any]:
    instance = entity.part("instance")
    return {
        "instance_id": instance.get("id"),
        "location": instance.get("location"),
        "group_id": instance.get("groupId"),
    }


SENSORS = (
    VrcxSensorDescription(
        key="world",
        value=lambda entity: entity.part("world").get("name") or entity.part("world").get("id"),
        attributes=_world_attributes,
    ),
    VrcxSensorDescription(
        key="instance_type",
        device_class=SensorDeviceClass.ENUM,
        options=list(INSTANCE_TYPES.values()),
        value=lambda entity: INSTANCE_TYPES.get(entity.part("instance").get("type")),
        attributes=_instance_attributes,
    ),
    VrcxSensorDescription(
        key="region",
        value=lambda entity: entity.part("instance").get("region"),
    ),
    VrcxSensorDescription(
        key="player_count",
        state_class=SensorStateClass.MEASUREMENT,
        value=lambda entity: entity.part("instance").get("playerCount"),
        attributes=lambda entity: {"source": entity.part("instance").get("playerCountSource")},
    ),
    VrcxSensorDescription(
        key="since",
        device_class=SensorDeviceClass.TIMESTAMP,
        value=lambda entity: dt_util.parse_datetime(entity.coordinator.data.get("since") or ""),
    ),
    VrcxSensorDescription(
        key="avatar",
        value=lambda entity: entity.part("user").get("avatarName"),
        attributes=lambda entity: {
            "avatar_id": entity.part("user").get("avatarId"),
            "image_url": entity.part("user").get("avatarImageUrl"),
            "thumbnail_url": entity.part("user").get("avatarThumbnailUrl"),
        },
    ),
    VrcxSensorDescription(
        key="status",
        device_class=SensorDeviceClass.ENUM,
        options=list(STATUSES.values()),
        value=lambda entity: STATUSES.get(entity.part("user").get("status")),
    ),
    VrcxSensorDescription(
        key="status_text",
        value=lambda entity: entity.part("user").get("statusDescription"),
    ),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: VrcxConfigEntry, async_add_entities: AddConfigEntryEntitiesCallback
) -> None:
    """Add the sensors."""
    async_add_entities(VrcxSensor(entry.runtime_data, description) for description in SENSORS)


class VrcxSensor(VrcxEntity, SensorEntity):
    """One value of the presence data."""

    entity_description: VrcxSensorDescription

    def __init__(self, coordinator: VrcxCoordinator, description: VrcxSensorDescription) -> None:
        """Read what the description says."""
        super().__init__(coordinator, description.key)
        self.entity_description = description

    @property
    def native_value(self) -> Any:
        """The value, or None where it does not apply."""
        return self.entity_description.value(self)

    @property
    def extra_state_attributes(self) -> Mapping[str, Any] | None:
        """The details that go with the value."""
        if attributes := self.entity_description.attributes:
            return attributes(self)
        return None
