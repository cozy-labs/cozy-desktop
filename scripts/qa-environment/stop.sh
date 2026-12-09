#!/bin/bash
#
# Stops what start.sh started and drops its data: the app (the container, or the Windows VM and its overlay), then
# the Cozy Stack.
#
set -uo pipefail
. "$(cd "$(dirname "$0")" && pwd)/common.sh"
if [ "$QA_PLATFORM" = linux ]; then
  docker rm -f "$DESKTOP_CONTAINER" >/dev/null 2>&1 && log "Twake Desktop stopped"
else
  windows_vm
  vm_shutdown && log "VM stopped"
  rm -f "$OVERLAY"
fi
compose down --volumes --remove-orphans
log "QA environment $QA_PROJECT stopped"
