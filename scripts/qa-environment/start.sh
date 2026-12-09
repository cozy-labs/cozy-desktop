#!/bin/bash
#
# Starts the QA environment of Twake Desktop, for manual or agent driven exploratory QA (twake-qa, driver desktop).
# Each start recreates it from scratch: the Cozy Stack (Drive, Settings, Home, Notes from the registry), its accounts,
# then the app built by build.sh, not yet connected (the onboarding is the first journey):
#   - QA_PLATFORM=linux: in the container $DESKTOP_CONTAINER on the network of the stack, a virtual X display
#     (1440x900, a system tray at the top right), driven by desktop-mcp.py (docker exec); the home of the user is
#     $QA_WORK/run/home (~/Twake, the synchronized folder);
#   - QA_PLATFORM=windows: in an overlay of the golden disk of the Windows VM of twake-qa (QA_WINDOWS_VM_ENV), on a
#     network that reaches nothing but the stack (*.cozy.test, 10.0.2.100), driven by Windows-MCP over HTTP.
#
#   scripts/qa-environment/build.sh && scripts/qa-environment/start.sh    # QA_VNC_PORT=5960 (Linux) to watch it
#
# Accounts (instance / password): http://alice.cozy.test:<QA_STACK_PORT> / alice1234, bob, charlie likewise.
#
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/common.sh"
[ "$QA_PLATFORM" = windows ] && windows_vm

if [ "$QA_PLATFORM" = linux ]; then
  [ -x "$REPO_DIR/dist/linux-unpacked/twakedesktop" ] && docker image inspect "$DESKTOP_IMAGE" >/dev/null 2>&1 \
    || die "not built: run build.sh first"
  docker rm -f "$DESKTOP_CONTAINER" >/dev/null 2>&1 || true
else
  [ -f "$APP_ARCHIVE" ] || die "not built: run QA_PLATFORM=windows build.sh first"
  [ -f "$GOLDEN" ] || die "no golden disk of the Windows VM: run $QA_WINDOWS_VM_ENV/build.sh first"
  vm_running && die "the Windows VM already runs (pid $(cat "$PIDFILE")): stop.sh first"
fi
rm -rf "$RUN"
mkdir -p "$RUN"

log "The Cozy Stack (compose project $QA_PROJECT)"
compose up -d --wait --wait-timeout 300
for _ in $(seq 1 60); do
  curl -sf "http://127.0.0.1:$QA_STACK_PORT/version" >/dev/null && { ready=true; break; }
  sleep 2
done
[ "${ready:-false}" = true ] || die "cozy-stack did not start within 2 minutes: docker compose -p $QA_PROJECT logs"

log "The accounts"
stack() { compose exec -T cozystack cozy-stack "$@"; }
for uid in $QA_USERS; do
  domain="$uid.$ROOT_DOMAIN:$QA_STACK_PORT"
  stack instances add "$domain" --passphrase "${uid}1234" --email "$uid@$ROOT_DOMAIN" --public-name "${uid^}" \
    --locale en --tz Europe/Paris --apps drive,settings,home,notes >/dev/null \
    || die "the instance $domain could not be created (the apps come from the registry: internet on the host?)"
  echo "    http://$domain / ${uid}1234"
done

if [ "$QA_PLATFORM" = linux ]; then
  log "Twake Desktop ($DESKTOP_CONTAINER)"
  mkdir -p "$RUN/home"
  # the screenshots of the agent go to the run directory of twake-qa (QA_RUN_DIR), at the same path
  CAPTURES_DIR="${QA_RUN_DIR:-$RUN/captures}"
  mkdir -p "$CAPTURES_DIR"
  VNC=()
  [ -n "${QA_VNC_PORT:-}" ] && VNC=(-e DESKTOP_VNC=1 -p "127.0.0.1:$QA_VNC_PORT:5900")
  docker run -d --name "$DESKTOP_CONTAINER" --user "$(id -u):$(id -g)" -e HOME=/home/user "${VNC[@]}" \
    --network "${QA_PROJECT}_default" --shm-size 1g \
    -v "$REPO_DIR/dist/linux-unpacked:/app:ro" -v "$RUN/home:/home/user" \
    -v "$CAPTURES_DIR:$CAPTURES_DIR" -e CAPTURES_DIR="$CAPTURES_DIR" "$DESKTOP_IMAGE" >/dev/null
  echo -n "    waiting for its window"
  for _ in $(seq 1 60); do
    if docker exec "$DESKTOP_CONTAINER" bash -c '. /tmp/desktop.env 2>/dev/null && xdotool search --onlyvisible --name "Twake"' >/dev/null 2>&1; then
      up=true; break
    fi
    echo -n "."; sleep 2
  done
  [ "${up:-false}" = true ] || { echo; docker exec "$DESKTOP_CONTAINER" tail -40 /tmp/app.log >&2; die "no window of Twake Desktop"; }
  echo " up"
  cat <<INFO

==> The QA environment of Twake Desktop (Linux) is up

  Twake Desktop: container $DESKTOP_CONTAINER (display :99, 1440x900)${QA_VNC_PORT:+, VNC on 127.0.0.1:$QA_VNC_PORT}, driven by
    docker exec -i $DESKTOP_CONTAINER /opt/desktop/desktop-mcp.py
  Home:          $RUN/home (the synchronized folder: ~/Twake; the configuration and logs: ~/.twake-desktop)
  Cozy:          http://alice.$ROOT_DOMAIN:$QA_STACK_PORT (alice1234; bob, charlie), from the host:
    curl --resolve alice.$ROOT_DOMAIN:$QA_STACK_PORT:127.0.0.1 http://alice.$ROOT_DOMAIN:$QA_STACK_PORT/...
  Emails:        http://127.0.0.1:$QA_MAIL_PORT (Mailpit)

Stop it with: scripts/qa-environment/stop.sh
INFO
  exit 0
fi

log "The Windows VM, on an overlay of its golden disk ($(date -r "$GOLDEN" '+%F %T'))"
rm -f "$OVERLAY"
qemu-img create -q -f qcow2 -F qcow2 -b "$GOLDEN" "$OVERLAY"
# restrict=on: no internet nor host; the guest reaches the stack on 10.0.2.100 only (*.cozy.test in its hosts file)
qemu_start "user,id=n0,restrict=on,hostfwd=tcp:127.0.0.1:$QA_SSH_PORT-:22,hostfwd=tcp:127.0.0.1:$QA_MCP_PORT-:8000,guestfwd=tcp:10.0.2.100:$QA_STACK_PORT-cmd:nc 127.0.0.1 $QA_STACK_PORT" \
  -drive "file=$OVERLAY,if=none,id=disk,format=qcow2,discard=unmap,cache=writeback" -device ide-hd,drive=disk,bus=ide.0,bootindex=1
echo -n "    waiting for ssh"
for _ in $(seq 1 120); do
  vm_ssh "exit 0" 2>/dev/null && { up=true; break; }
  vm_running || die "the VM exited"
  echo -n "."; sleep 5
done
[ "${up:-false}" = true ] || { vm_screenshot "$RUN/boot.ppm"; die "no ssh within 10 minutes, see $RUN/boot.ppm"; }
echo " up"

log "Twake Desktop in the VM (C:\\qa\\twake-desktop), Windows-MCP with a new key"
( umask 077; openssl rand -hex 24 > "$MCP_KEY_FILE" )
vm_ssh "New-Item -ItemType Directory -Force C:\\qa | Out-Null"
vm_scp "$APP_ARCHIVE" "C:/qa/twake-desktop.tgz"
vm_scp "$SCRIPT_DIR/windows/configure.ps1" "C:/qa/configure-twake-desktop.ps1"
vm_scp "$SCRIPT_DIR/windows/desktop.ps1" "C:/qa/desktop-twake-desktop.ps1"
hosts="$(for u in $QA_USERS; do printf '%s ' "$u.$ROOT_DOMAIN" "$u-drive.$ROOT_DOMAIN" "$u-settings.$ROOT_DOMAIN" "$u-home.$ROOT_DOMAIN" "$u-notes.$ROOT_DOMAIN"; done)"
vm_ssh "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\qa\\configure-twake-desktop.ps1 -Hosts '$hosts' -Port $QA_STACK_PORT -Users '$QA_USERS' -McpKey $(cat "$MCP_KEY_FILE")" \
  | sed 's/^/    /'
echo -n "    waiting for Windows-MCP"
for _ in $(seq 1 60); do
  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -H "Authorization: Bearer $(cat "$MCP_KEY_FILE")" \
    --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"start.sh","version":"1"}}}' \
    "http://127.0.0.1:$QA_MCP_PORT/mcp" || true)"
  [ "$code" = 200 ] && { mcp=true; break; }
  echo -n "."; sleep 5
done
[ "${mcp:-false}" = true ] || die "Windows-MCP does not answer on 127.0.0.1:$QA_MCP_PORT (C:\\qa\\mcp.log in the VM)"
echo " up"

cat <<INFO

==> The QA environment of Twake Desktop (Windows) is up

  Twake Desktop: C:\\qa\\twake-desktop\\Twake Desktop.exe in the VM (the synchronized folder: C:\\Users\\Administrator\\Twake)
  MCP:           http://127.0.0.1:$QA_MCP_PORT/mcp (Windows-MCP, UI Automation)
  ssh:           ssh -i $SSH_KEY -p $QA_SSH_PORT Administrator@127.0.0.1${QA_VNC_DISPLAY:+
  VNC:           127.0.0.1:$((5900 + QA_VNC_DISPLAY))}
  Cozy:          http://alice.$ROOT_DOMAIN:$QA_STACK_PORT (alice1234; bob, charlie), from the host:
    curl --resolve alice.$ROOT_DOMAIN:$QA_STACK_PORT:127.0.0.1 http://alice.$ROOT_DOMAIN:$QA_STACK_PORT/...
  Emails:        http://127.0.0.1:$QA_MAIL_PORT (Mailpit)

Stop it with: QA_PLATFORM=windows scripts/qa-environment/stop.sh
INFO
