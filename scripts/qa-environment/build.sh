#!/bin/bash
#
# Builds Twake Desktop from the working tree, unpacked and unsigned, for the QA environment (start.sh), in a Node
# container: the Node and Yarn of the host are not used.
#
#   scripts/qa-environment/build.sh                       # Linux: dist/linux-unpacked, and the image of the desktop
#   QA_PLATFORM=windows QA_WINDOWS_VM_ENV=<twake-qa>/qa-environments/outlook scripts/qa-environment/build.sh
#
# Windows: the app is packaged from Linux (dist/win-unpacked, then dist/twake-desktop-win.tgz), but its two native
# modules without prebuilt binaries (@parcel/watcher, @gyselroth/windows-fsstat) are compiled in the Windows VM of
# twake-qa: an overlay of its golden disk, with the internet, Node and the Build Tools of Visual Studio installed for
# the occasion (windows/natives.ps1, about 30 minutes), then thrown away. They are cached in $QA_WORK/natives by
# Electron version and the versions of the two modules: a commit that changes neither does not start the VM.
#
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/common.sh"
cd "$REPO_DIR"

log "Dependencies (yarn install)"
node_run yarn install --frozen-lockfile --non-interactive --network-timeout 600000
log "Assets (CSS, Elm)"
node_run yarn build:css
node_run yarn build:elm
ELECTRON_VERSION="$(node_run node -p "require('electron/package.json').version")"

if [ "$QA_PLATFORM" = linux ]; then
  log "Native modules for Electron $ELECTRON_VERSION"
  node_run yarn install:electron
  log "The app (dist/linux-unpacked)"
  rm -rf dist/linux-unpacked
  node_run node_modules/.bin/electron-builder -c scripts/qa-environment/electron-builder.qa.js --linux
  log "The image of the desktop ($DESKTOP_IMAGE)"
  docker build -q -t "$DESKTOP_IMAGE" "$SCRIPT_DIR/desktop" >/dev/null
  log "Built"
  exit 0
fi

windows_vm
NATIVE_MODULES=("@parcel/watcher" "@gyselroth/windows-fsstat")
# the key of the natives: Electron, the resolution of the two modules in yarn.lock, natives.ps1
key="$( { echo "$ELECTRON_VERSION"; grep -A3 -E '^"?(@parcel/watcher|@gyselroth/windows-fsstat)@' yarn.lock; cat "$SCRIPT_DIR/windows/natives.ps1"; } \
  | sha256sum | cut -c1-16)"
natives="$QA_WORK/natives/$key.tgz"
if [ -f "$natives" ]; then
  log "Native modules for Windows: cached ($natives)"
else
  log "Native modules for Windows: compiled in the Windows VM (Electron $ELECTRON_VERSION)"
  [ -f "$GOLDEN" ] || die "no golden disk of the Windows VM: run $QA_WINDOWS_VM_ENV/build.sh first"
  vm_running && die "the Windows VM runs (pid $(cat "$PIDFILE")): stop it first"
  mkdir -p "$QA_WORK/natives"
  src="$QA_WORK/natives/src.tgz"
  tar -czf "$src" --exclude='*/build' -C "$REPO_DIR" \
    "${NATIVE_MODULES[@]/#/node_modules/}" node_modules/node-addon-api node_modules/nan node_modules/node-gyp-build
  NODE_VERSION="$(node_run node --version)"
  overlay="$QA_WORK/natives/build.qcow2"
  rm -f "$overlay"
  qemu-img create -q -f qcow2 -F qcow2 -b "$GOLDEN" "$overlay"
  # the internet for this build only (nodejs.org, Microsoft, electronjs.org)
  qemu_start "user,id=n0,hostfwd=tcp:127.0.0.1:$QA_SSH_PORT-:22" \
    -drive "file=$overlay,if=none,id=disk,format=qcow2,discard=unmap,cache=writeback" -device ide-hd,drive=disk,bus=ide.0,bootindex=1
  trap 'vm_shutdown; rm -f "$overlay"' EXIT
  echo -n "    waiting for ssh"
  for _ in $(seq 1 120); do
    vm_ssh "exit 0" 2>/dev/null && { up=true; break; }
    vm_running || die "the VM exited"
    echo -n "."; sleep 5
  done
  [ "${up:-false}" = true ] || die "no ssh within 10 minutes"
  echo " up"
  vm_ssh "New-Item -ItemType Directory -Force C:\\qa\\natives | Out-Null"
  vm_scp "$src" "C:/qa/natives/src.tgz"
  vm_scp "$SCRIPT_DIR/windows/natives.ps1" "C:/qa/natives/natives.ps1"
  vm_ssh "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\qa\\natives\\natives.ps1 -NodeVersion $NODE_VERSION -ElectronVersion $ELECTRON_VERSION -Modules '${NATIVE_MODULES[*]}'" \
    | sed 's/^/    /'
  scp -i "$SSH_KEY" -P "$QA_SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o LogLevel=ERROR "Administrator@127.0.0.1:C:/qa/natives/natives.tgz" "$natives.part"
  mv "$natives.part" "$natives"
  rm -f "$src"
  vm_shutdown; rm -f "$overlay"; trap - EXIT
  # only the natives of the current key are kept
  find "$QA_WORK/natives" -name '*.tgz' ! -name "$key.tgz" -delete
fi

log "The app (dist/win-unpacked): the native modules of Windows in node_modules while it is packaged"
hidden=()
restore() {
  for m in "${hidden[@]}"; do rm -rf "node_modules/$m/build"; [ -d "node_modules/$m/build.qa-linux" ] && mv "node_modules/$m/build.qa-linux" "node_modules/$m/build"; done
}
trap restore EXIT
# every native module built for Linux is put aside: Windows gets the compiled ones, or the prebuilds of the others
for gyp in node_modules/*/binding.gyp node_modules/@*/*/binding.gyp; do
  m="$(dirname "${gyp#node_modules/}")"
  [ -d "node_modules/$m/build" ] || [[ " ${NATIVE_MODULES[*]} " == *" $m "* ]] || continue
  rm -rf "node_modules/$m/build.qa-linux"
  [ -d "node_modules/$m/build" ] && mv "node_modules/$m/build" "node_modules/$m/build.qa-linux"
  hidden+=("$m")
done
tar -xzf "$natives" -C "$REPO_DIR"
rm -rf dist/win-unpacked
node_run node_modules/.bin/electron-builder -c scripts/qa-environment/electron-builder.qa.js --win --x64
restore; trap - EXIT
tar -czf "$APP_ARCHIVE" -C dist win-unpacked
log "Built: $APP_ARCHIVE ($(du -h "$APP_ARCHIVE" | cut -f1))"
