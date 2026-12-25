"""Setup through the user interface."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult
from homeassistant.const import CONF_API_KEY, CONF_URL, CONF_VERIFY_SSL
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import TextSelector, TextSelectorConfig, TextSelectorType
import voluptuous as vol
from yarl import URL

from .api import Presence, VrcxClient, VrcxError
from .const import DOMAIN

_PASSWORD = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))


def _schema(defaults: Mapping[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_URL, default=defaults.get(CONF_URL, vol.UNDEFINED)): str,
            vol.Required(CONF_API_KEY): _PASSWORD,
            vol.Required(CONF_VERIFY_SSL, default=defaults.get(CONF_VERIFY_SSL, True)): bool,
        }
    )


class VrcxConfigFlow(ConfigFlow, domain=DOMAIN):
    """One entry per VRChat account."""

    VERSION = 1

    async def _try(self, data: Mapping[str, Any]) -> tuple[Presence | None, dict[str, str]]:
        url = URL(data[CONF_URL])
        if url.scheme not in ("http", "https") or not url.host:
            return None, {CONF_URL: "invalid_url"}
        client = VrcxClient(
            async_get_clientsession(self.hass, verify_ssl=data[CONF_VERIFY_SSL]),
            data[CONF_URL],
            data[CONF_API_KEY],
        )
        try:
            presence = await client.presence()
        except VrcxError as err:
            return None, {"base": err.reason}
        # The account names the entry, so there has to be one.
        if not presence.get("user"):
            return None, {"base": "not_signed_in"}
        return presence, {}

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Ask for the server and a key."""
        errors: dict[str, str] = {}
        if user_input is not None:
            data = {**user_input, CONF_URL: user_input[CONF_URL].strip().rstrip("/")}
            presence, errors = await self._try(data)
            if presence:
                await self.async_set_unique_id(presence["user"]["id"])
                self._abort_if_unique_id_configured()
                return self.async_create_entry(title=presence["user"]["displayName"], data=data)
        return self.async_show_form(
            step_id="user", data_schema=_schema(user_input or {}), errors=errors
        )

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the address or key of an existing entry."""
        entry = self._get_reconfigure_entry()
        errors: dict[str, str] = {}
        if user_input is not None:
            data = {**user_input, CONF_URL: user_input[CONF_URL].strip().rstrip("/")}
            presence, errors = await self._try(data)
            if presence:
                await self.async_set_unique_id(presence["user"]["id"])
                self._abort_if_unique_id_mismatch()
                return self.async_update_reload_and_abort(entry, data_updates=data)
        return self.async_show_form(
            step_id="reconfigure", data_schema=_schema(user_input or entry.data), errors=errors
        )

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        """Start over with a new key after the old one was refused."""
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask for the new key."""
        entry = self._get_reauth_entry()
        errors: dict[str, str] = {}
        if user_input is not None:
            presence, errors = await self._try({**entry.data, **user_input})
            if presence:
                await self.async_set_unique_id(presence["user"]["id"])
                self._abort_if_unique_id_mismatch()
                return self.async_update_reload_and_abort(entry, data_updates=user_input)
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=vol.Schema({vol.Required(CONF_API_KEY): _PASSWORD}),
            errors=errors,
        )
