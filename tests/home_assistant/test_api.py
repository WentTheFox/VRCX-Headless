"""The client against a small HTTP server that answers as VRCX-Headless does."""

from __future__ import annotations

import json

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer
import pytest

from custom_components.vrcx_headless.api import (
    VrcxApiDisabledError,
    VrcxAuthError,
    VrcxClient,
    VrcxError,
    VrcxScopeError,
)

from .conftest import presence_fixture

KEY = "vrcx_00000000_test"


@pytest.fixture
async def serve(socket_enabled):
    """Start a server with one handler for both routes, and return a client for it."""
    servers: list[TestServer] = []
    session = aiohttp.ClientSession()

    async def start(handler) -> VrcxClient:
        app = web.Application()
        app.router.add_get("/api/v1/presence", handler)
        app.router.add_get("/api/v1/presence/stream", handler)
        server = TestServer(app)
        await server.start_server()
        servers.append(server)
        return VrcxClient(session, str(server.make_url("/")), KEY)

    yield start
    await session.close()
    for server in servers:
        await server.close()


async def test_reads_presence_with_the_key(serve) -> None:
    snapshot = presence_fixture("in-world")

    async def handler(request: web.Request) -> web.Response:
        assert request.headers["Authorization"] == f"Bearer {KEY}"
        return web.json_response({"ok": True, "presence": snapshot})

    client = await serve(handler)
    assert await client.presence() == snapshot


async def test_reads_the_stream_past_keepalives(serve) -> None:
    snapshots = [presence_fixture("in-world"), presence_fixture("offline")]

    async def handler(request: web.Request) -> web.StreamResponse:
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for snapshot in snapshots:
            await response.write(b":\n\n")
            await response.write(f"data: {json.dumps(snapshot)}\n\n".encode())
        return response

    client = await serve(handler)
    assert [snapshot async for snapshot in client.stream()] == snapshots


@pytest.mark.parametrize(
    ("status", "error"),
    [
        (401, VrcxAuthError),
        (403, VrcxScopeError),
        (404, VrcxApiDisabledError),
        (503, VrcxError),
    ],
)
async def test_maps_refusals(serve, status, error) -> None:
    async def handler(request: web.Request) -> web.Response:
        return web.json_response({"ok": False}, status=status)

    client = await serve(handler)
    with pytest.raises(error):
        await client.presence()
    with pytest.raises(error):
        [snapshot async for snapshot in client.stream()]


async def test_rejects_a_version_it_does_not_know(serve) -> None:
    async def handler(request: web.Request) -> web.Response:
        return web.json_response({"ok": True, "presence": {"version": 2}})

    client = await serve(handler)
    with pytest.raises(VrcxError):
        await client.presence()
