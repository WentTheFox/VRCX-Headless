"""Constants for the VRCX-Headless integration."""

DOMAIN = "vrcx_headless"

PRESENCE_PATH = "/api/v1/presence"
STREAM_PATH = "/api/v1/presence/stream"
STATUS_PATH = "/api/v1/presence/status"

# VRChat's names for the statuses, and as Home Assistant can translate them.
STATUSES = {"join me": "join_me", "active": "active", "ask me": "ask_me", "busy": "busy"}

# The server writes to a quiet stream every 25 s; three of those missed is a dead connection.
STREAM_READ_TIMEOUT = 75
CONNECT_TIMEOUT = 10

# Nothing announces that an unreachable server is back, so it is tried again, less often each time.
RECONNECT_MIN = 1
RECONNECT_MAX = 60
