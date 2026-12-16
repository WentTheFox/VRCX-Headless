#!/bin/sh
# Installs VRCX Headless Agent for the current user from an extracted
# distribution: the launcher, URI handler, desktop entry, systemd user unit
# and optional login autostart. Works on CachyOS/Arch and other distros with
# a POSIX shell and systemd (or just a desktop environment).
set -eu

SOURCE=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PREFIX=${VRCX_AGENT_PREFIX:-$HOME/.local/share/vrcx-agent}
BIN_DIR=${VRCX_AGENT_BIN_DIR:-$HOME/.local/bin}
APPLICATIONS_DIR=${XDG_DATA_HOME:-$HOME/.local/share}/applications
AUTOSTART_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/autostart
SYSTEMD_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
ICON_DIR=${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps

if [ -e "$PREFIX" ]; then
    echo "Replacing existing install at $PREFIX" >&2
    rm -rf "$PREFIX"
fi
mkdir -p "$(dirname "$PREFIX")"
cp -a "$SOURCE" "$PREFIX"
mkdir -p "$BIN_DIR" "$APPLICATIONS_DIR" "$AUTOSTART_DIR" "$SYSTEMD_DIR" "$ICON_DIR"

ln -sf "$PREFIX/bin/vrcx-agent" "$BIN_DIR/vrcx-agent"
if [ -f "$PREFIX/vrcx/images/VRCX.png" ]; then
    cp -f "$PREFIX/vrcx/images/VRCX.png" "$ICON_DIR/vrcx-agent.png"
    ICON="$ICON_DIR/vrcx-agent.png"
else
    ICON="vrcx-agent"
fi
EXEC="$BIN_DIR/vrcx-agent"

for file in "$PREFIX/packaging/vrcx-agent.desktop" "$PREFIX/packaging/vrcx-agent.service"; do
    sed -e "s|@EXEC@|$EXEC|g" -e "s|@ICON@|$ICON|g" "$file" > "$file.installed"
done
cp -f "$PREFIX/packaging/vrcx-agent.desktop.installed" "$APPLICATIONS_DIR/vrcx-agent.desktop"
cp -f "$PREFIX/packaging/vrcx-agent.service.installed" "$SYSTEMD_DIR/vrcx-agent.service"
rm -f "$PREFIX/packaging"/*.installed

if [ "${VRCX_AGENT_AUTOSTART:-1}" = "1" ]; then
    cat > "$AUTOSTART_DIR/vrcx-agent.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=VRCX Headless Agent
Exec=$EXEC --no-open
Icon=$ICON
Terminal=false
X-GNOME-Autostart-enabled=true
EOF
fi

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APPLICATIONS_DIR" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache "$(dirname "$(dirname "$(dirname "$ICON_DIR")")")" >/dev/null 2>&1 || true
fi
if command -v systemctl >/dev/null 2>&1 && [ "${VRCX_AGENT_SYSTEMD:-1}" = "1" ]; then
    systemctl --user daemon-reload || true
    systemctl --user enable --now vrcx-agent.service || echo "Could not enable vrcx-agent.service; start it with: systemctl --user start vrcx-agent" >&2
fi

echo "Installed VRCX Headless Agent to $PREFIX"
echo "Run 'vrcx-agent' to open the UI, or 'vrcx-agent --no-open' to run without a browser."
