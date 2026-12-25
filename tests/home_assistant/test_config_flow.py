"""Adding, re-keying and moving an account."""

from __future__ import annotations

from homeassistant.config_entries import SOURCE_USER
from homeassistant.const import CONF_API_KEY, CONF_URL
from homeassistant.data_entry_flow import FlowResultType
import pytest

from custom_components.vrcx_headless.api import (
    VrcxApiDisabledError,
    VrcxAuthError,
    VrcxError,
    VrcxScopeError,
)
from custom_components.vrcx_headless.const import DOMAIN

from .conftest import ENTRY_DATA, presence_fixture


async def start(hass, data=ENTRY_DATA):
    form = await hass.config_entries.flow.async_init(DOMAIN, context={"source": SOURCE_USER})
    return await hass.config_entries.flow.async_configure(form["flow_id"], data)


async def test_creates_an_entry_named_after_the_account(hass, client) -> None:
    result = await start(hass, {**ENTRY_DATA, CONF_URL: " http://vrcx.test:9000/ "})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "Example User"
    assert result["data"] == ENTRY_DATA


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        (VrcxError("x"), "cannot_connect"),
        (VrcxAuthError("x"), "invalid_auth"),
        (VrcxScopeError("x"), "missing_scope"),
        (VrcxApiDisabledError("x"), "api_disabled"),
    ],
)
async def test_says_what_is_wrong(hass, client, error, reason) -> None:
    client.current = error
    result = await start(hass)
    assert result["errors"] == {"base": reason}


async def test_needs_a_signed_in_server(hass, client) -> None:
    client.current = {**presence_fixture("offline"), "user": None}
    result = await start(hass)
    assert result["errors"] == {"base": "not_signed_in"}


async def test_needs_an_http_address(hass, client) -> None:
    result = await start(hass, {**ENTRY_DATA, CONF_URL: "vrcx.test:9000"})
    assert result["errors"] == {CONF_URL: "invalid_url"}


async def test_refuses_a_second_entry_for_the_account(hass, client, entry) -> None:
    entry.add_to_hass(hass)
    result = await start(hass)
    assert result["reason"] == "already_configured"


async def test_reauth_stores_the_new_key(hass, client, entry) -> None:
    entry.add_to_hass(hass)
    form = await entry.start_reauth_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        form["flow_id"], {CONF_API_KEY: "vrcx_11111111_new"}
    )
    await hass.async_block_till_done()
    assert result["reason"] == "reauth_successful"
    assert entry.data[CONF_API_KEY] == "vrcx_11111111_new"


async def test_reconfigure_refuses_another_account(hass, client, entry) -> None:
    entry.add_to_hass(hass)
    other = presence_fixture("in-world")
    other["user"]["id"] = "usr_00000000-0000-4000-8000-000000000009"
    client.current = other
    form = await entry.start_reconfigure_flow(hass)
    result = await hass.config_entries.flow.async_configure(form["flow_id"], ENTRY_DATA)
    assert result["reason"] == "unique_id_mismatch"
