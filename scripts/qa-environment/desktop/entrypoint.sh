#!/bin/bash
#
# The desktop of the container: Xvfb, a session bus with the accessibility bus, openbox, a system tray (stalonetray),
# then Twake Desktop (/app, the unpacked build) with its home in $HOME (start.sh mounts it: the synchronized folder ~/Twake, the configuration and logs in ~/.twake-desktop).
# desktop-mcp.py (docker exec) finds the bus in /tmp/desktop.env. The app is started again when it exits, unless
# /tmp/app.stopped exists (the agent may quit it); its output goes to /tmp/app.log.
#
set -euo pipefail
SIZE="${DESKTOP_SIZE:-1440x900}"
mkdir -p "${HOME:?}"
# run as any uid (that of the caller): dbus needs a user and a group for it
getent passwd "$(id -u)" >/dev/null || echo "qa-$(id -u):x:$(id -u):$(id -g):QA:$HOME:/bin/bash" >> /etc/passwd
getent group "$(id -g)" >/dev/null || echo "qa-$(id -g):x:$(id -g):" >> /etc/group
Xvfb :99 -screen 0 "${SIZE}x24" -nolisten tcp &
for _ in $(seq 1 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
eval "$(dbus-launch --sh-syntax)"
export DBUS_SESSION_BUS_ADDRESS
/usr/libexec/at-spi-bus-launcher --launch-immediately &
sleep 1
printf 'export DISPLAY=%q\nexport DBUS_SESSION_BUS_ADDRESS=%q\nexport HOME=%q\n' "$DISPLAY" "$DBUS_SESSION_BUS_ADDRESS" "$HOME" > /tmp/desktop.env
openbox &
# the tray (XEmbed), top right, as on a desktop panel
stalonetray --geometry 4x1-0+0 --grow-gravity NE --icon-size 24 --kludges force_icons_size --skip-taskbar \
  --sticky --window-strut top >/dev/null 2>&1 &
sleep 0.5
# VNC (start.sh publishes it on 127.0.0.1 when QA_VNC_PORT is set): to watch or drive the desktop by hand
[ "${DESKTOP_VNC:-0}" = 1 ] && x11vnc -display :99 -forever -shared -nopw -quiet -rfbport 5900 >/dev/null 2>&1 &
touch /tmp/app.log
APP=/app/twakedesktop-bin
[ -x "$APP" ] || APP=/app/twakedesktop
while true; do
  if [ ! -e /tmp/app.stopped ]; then
    echo "==> $(date -u +%FT%TZ) Twake Desktop starts" >> /tmp/app.log
    # no sandbox: no user namespaces in a container; the accessibility tree of Chromium for the agent
    "$APP" --no-sandbox --disable-gpu --force-renderer-accessibility >> /tmp/app.log 2>&1 || true
    echo "==> $(date -u +%FT%TZ) Twake Desktop exited" >> /tmp/app.log
  fi
  sleep 2
done
