"""Constants for the VRCX-Headless integration."""

DOMAIN = "vrcx_headless"

PRESENCE_PATH = "/api/v1/presence"
STREAM_PATH = "/api/v1/presence/stream"

# The server writes to a quiet stream every 25 s; three of those missed is a dead connection.
STREAM_READ_TIMEOUT = 75
CONNECT_TIMEOUT = 10

# Nothing announces that an unreachable server is back, so it is tried again, less often each time.
RECONNECT_MIN = 1
RECONNECT_MAX = 60
