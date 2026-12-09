# Twake Desktop (Linux) on a virtual X server, driven by desktop-mcp.py (screenshots, mouse, keyboard, the AT-SPI
# accessibility tree, the files of the user). The app itself (dist/linux-unpacked of build.sh) is mounted by start.sh:
# the image only changes with this directory.
FROM debian:trixie-slim

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libgtk-3-0t64 libnss3 libxss1 libasound2t64 libgbm1 libxshmfence1 libnotify4 libsecret-1-0 libxtst6 \
      libdrm2 libxkbfile1 libatspi2.0-0t64 xdg-utils desktop-file-utils shared-mime-info \
      xvfb openbox xdotool x11-utils x11vnc imagemagick stalonetray \
      dbus dbus-x11 at-spi2-core python3 python3-pyatspi gir1.2-atspi-2.0 \
      fonts-dejavu fonts-liberation fonts-noto-color-emoji ca-certificates curl procps \
 && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1000 qa \
 && mkdir -p /home/qa/.config/openbox \
 && sed 's#</applications>#<application class="*" type="normal"><decor>yes</decor></application></applications>#' \
      /etc/xdg/openbox/rc.xml > /home/qa/.config/openbox/rc.xml \
 && chmod -R a+rX /home/qa/.config \
 # any uid may run it (start.sh runs it as the caller): the X socket directory, and its user added by the entrypoint
 && mkdir -m 1777 /tmp/.X11-unix && chmod 666 /etc/passwd /etc/group
COPY desktop-mcp.py entrypoint.sh /opt/desktop/
RUN chmod 755 /opt/desktop/entrypoint.sh /opt/desktop/desktop-mcp.py
USER qa
ENV DISPLAY=:99 LANG=C.UTF-8 GNOME_ACCESSIBILITY=1 ACCESSIBILITY_ENABLED=1 NO_AT_BRIDGE=0
ENTRYPOINT ["/opt/desktop/entrypoint.sh"]
