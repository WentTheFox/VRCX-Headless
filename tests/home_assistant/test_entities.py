"""What Home Assistant shows, and how it follows the stream."""

from __future__ import annotations

from unittest.mock import patch

from homeassistant.config_entries import SOURCE_REAUTH, ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
import pytest

from custom_components.vrcx_headless.api import VrcxAuthError, VrcxError, VrcxWriteError

from .conftest import presence_fixture


async def setup(hass: HomeAssistant, entry) -> None:
    entry.add_to_hass(hass)
    await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()


def state(hass: HomeAssistant, entity_id: str) -> str:
    return hass.states.get(entity_id).state


async def test_shows_the_world_instance_and_status(hass, client, entry) -> None:
    await setup(hass, entry)

    assert state(hass, "binary_sensor.vrchat_in_world") == "on"
    assert state(hass, "sensor.vrchat_world") == "Example World"
    world = hass.states.get("sensor.vrchat_world").attributes
    assert world["world_id"].startswith("wrld_")
    assert world["capacity"] == 40
    assert state(hass, "sensor.vrchat_instance_type") == "public"
    assert hass.states.get("sensor.vrchat_instance_type").attributes["instance_id"] == "12345"
    assert state(hass, "sensor.vrchat_region") == "eu"
    assert state(hass, "sensor.vrchat_players") == "17"
    assert state(hass, "sensor.vrchat_in_world_since") == "2026-01-01T20:00:00+00:00"
    assert state(hass, "sensor.vrchat_avatar") == "Example Avatar"
    assert state(hass, "sensor.vrchat_status") == "join_me"
    assert state(hass, "sensor.vrchat_status_text") == "Come say hi"
    assert state(hass, "image.vrchat_world_image") != "unavailable"
    assert state(hass, "image.vrchat_profile_picture") != "unavailable"


async def test_follows_the_stream(hass, client, entry) -> None:
    await setup(hass, entry)

    client.queue.put_nowait(presence_fixture("offline"))
    await hass.async_block_till_done(wait_background_tasks=False)

    assert state(hass, "binary_sensor.vrchat_in_world") == "off"
    assert state(hass, "sensor.vrchat_world") == "unknown"
    assert state(hass, "sensor.vrchat_players") == "unknown"
    assert state(hass, "sensor.vrchat_status") == "active"
    assert state(hass, "image.vrchat_world_image") == "unavailable"


async def test_is_unavailable_while_disconnected_and_reconnects(hass, client, entry) -> None:
    with patch("custom_components.vrcx_headless.coordinator.RECONNECT_MIN", 0):
        await setup(hass, entry)

        client.queue.put_nowait(VrcxError("gone"))
        await hass.async_block_till_done(wait_background_tasks=False)
        assert state(hass, "sensor.vrchat_world") == "unavailable"

        client.queue.put_nowait(presence_fixture("in-world"))
        await hass.async_block_till_done(wait_background_tasks=False)

    assert client.connections == 2
    assert state(hass, "sensor.vrchat_world") == "Example World"


async def test_a_refused_key_asks_for_a_new_one(hass, client, entry) -> None:
    await setup(hass, entry)

    client.queue.put_nowait(VrcxAuthError("revoked"))
    await hass.async_block_till_done(wait_background_tasks=False)

    flows = hass.config_entries.flow.async_progress()
    assert [flow["context"]["source"] for flow in flows] == [SOURCE_REAUTH]


async def test_retries_setup_while_the_server_is_away(hass, client, entry) -> None:
    client.current = VrcxError("refused")
    await setup(hass, entry)
    assert entry.state is ConfigEntryState.SETUP_RETRY


async def test_unloads(hass, client, entry) -> None:
    await setup(hass, entry)
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert entry.state is ConfigEntryState.NOT_LOADED


async def test_changes_the_status(hass, client, entry) -> None:
    await setup(hass, entry)
    assert state(hass, "select.vrchat_status") == "join_me"
    assert state(hass, "text.vrchat_status_text") == "Come say hi"

    await hass.services.async_call(
        "select",
        "select_option",
        {"entity_id": "select.vrchat_status", "option": "busy"},
        blocking=True,
    )
    await hass.services.async_call(
        "text",
        "set_value",
        {"entity_id": "text.vrchat_status_text", "value": "Away"},
        blocking=True,
    )
    assert client.changes == [{"status": "busy"}, {"statusDescription": "Away"}]


async def test_reports_a_refused_change(hass, client, entry) -> None:
    await setup(hass, entry)
    client.refusal = VrcxWriteError("missing_write_scope")

    with pytest.raises(HomeAssistantError) as raised:
        await hass.services.async_call(
            "text",
            "set_value",
            {"entity_id": "text.vrchat_status_text", "value": "Away"},
            blocking=True,
        )
    assert raised.value.translation_key == "missing_write_scope"
