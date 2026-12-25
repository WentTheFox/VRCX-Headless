"""A fake server client, and the presence data the server's own tests produce."""

from __future__ import annotations

import asyncio
from collections.abc import Generator
import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

from homeassistant.const import CONF_API_KEY, CONF_URL, CONF_VERIFY_SSL
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.vrcx_headless.const import DOMAIN

FIXTURES = Path(__file__).parent.parent / "fixtures" / "presence"


def presence_fixture(name: str) -> dict[str, Any]:
    """One of the snapshots server/test/presence.test.ts checks the server against."""
    return json.loads((FIXTURES / f"{name}.json").read_text(encoding="utf-8"))


ENTRY_DATA = {
    CONF_URL: "http://vrcx.test:9000",
    CONF_API_KEY: "vrcx_00000000_test",
    CONF_VERIFY_SSL: True,
}


class FakeClient:
    """Stands in for VrcxClient. Tests push snapshots or errors into its stream."""

    def __init__(self) -> None:
        self.current: dict[str, Any] | Exception = presence_fixture("in-world")
        self.queue: asyncio.Queue[Any] = asyncio.Queue()
        self.connections = 0
        self.changes: list[dict[str, str]] = []
        self.refusal: Exception | None = None

    async def presence(self) -> dict[str, Any]:
        if isinstance(self.current, Exception):
            raise self.current
        return self.current

    async def set_status(self, change: dict[str, str]) -> None:
        if self.refusal:
            raise self.refusal
        self.changes.append(change)

    async def stream(self):
        self.connections += 1
        while True:
            item = await self.queue.get()
            if isinstance(item, Exception):
                raise item
            if item is None:
                return
            yield item


@pytest.fixture(autouse=True)
def _custom_integrations(enable_custom_integrations: None) -> None:
    """Let Home Assistant load custom_components/."""


@pytest.fixture
def client() -> Generator[FakeClient]:
    """Used by both setup and the config flow."""
    fake = FakeClient()
    with (
        patch("custom_components.vrcx_headless.VrcxClient", return_value=fake),
        patch("custom_components.vrcx_headless.config_flow.VrcxClient", return_value=fake),
    ):
        yield fake


@pytest.fixture
def entry() -> MockConfigEntry:
    """A configured account."""
    return MockConfigEntry(
        domain=DOMAIN,
        data=ENTRY_DATA,
        title="Example User",
        unique_id=presence_fixture("in-world")["user"]["id"],
    )
