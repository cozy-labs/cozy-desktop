# Shared by build.sh, start.sh and stop.sh (sourced).
#
# QA_PLATFORM: linux (the default: the app in a container, on a virtual X display) or windows (the app in a Windows
# VM: that of twake-qa, QA_WINDOWS_VM_ENV). twake-qa enrolls one project per platform, with their own ports.
QA_PLATFORM="${QA_PLATFORM:-linux}"
case "$QA_PLATFORM" in linux|windows) ;; *) echo "QA_PLATFORM: linux or windows, not $QA_PLATFORM" >&2; exit 1 ;; esac
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
QA_WORK="${QA_WORK:-$HOME/.cache/twake-qa/cozy-desktop-$QA_PLATFORM}"   # the run (home of the user), the natives
RUN="$QA_WORK/run"
mkdir -p "$QA_WORK"

QA_PROJECT="${QA_PROJECT:-twake-desktop-qa-$QA_PLATFORM}"   # the compose project of the Cozy Stack
if [ "$QA_PLATFORM" = linux ]; then
  export QA_STACK_PORT="${QA_STACK_PORT:-19400}" QA_MAIL_PORT="${QA_MAIL_PORT:-19401}"
else
  export QA_STACK_PORT="${QA_STACK_PORT:-19410}" QA_MAIL_PORT="${QA_MAIL_PORT:-19411}"
fi
ROOT_DOMAIN=cozy.test
QA_USERS="alice bob charlie"   # the aliases of docker-compose.yaml name them
DESKTOP_IMAGE="${DESKTOP_IMAGE:-twake-desktop-qa:latest}"
DESKTOP_CONTAINER="${DESKTOP_CONTAINER:-twake-desktop-qa}"

log() { echo "==> $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

compose() {
  docker compose -p "$QA_PROJECT" -f "$SCRIPT_DIR/docker-compose.yaml" "$@"
}

# node_run <command...>: in a Node container (the Node of .nvmrc), as the caller, with the caches of Yarn, Electron,
# electron-builder and Elm in .qa-cache of the working tree (kept by twake-qa next to node_modules). In a git worktree
# (twake-qa's), .git points to the main repository: it is mounted too, read only, for the git of Yarn's git dependencies.
node_run() {
  local git_dir mounts=()
  git_dir="$(git -C "$REPO_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
  [ -n "$git_dir" ] && [ "${git_dir#"$REPO_DIR"/}" = "$git_dir" ] && mounts=(-v "$git_dir:$git_dir:ro")
  docker run --rm --network host -u "$(id -u):$(id -g)" -v "$REPO_DIR:$REPO_DIR" "${mounts[@]}" -w "$REPO_DIR" \
    -e HOME=/tmp -e QA_PLATFORM="$QA_PLATFORM" \
    -e YARN_CACHE_FOLDER="$REPO_DIR/.qa-cache/yarn" \
    -e ELECTRON_CACHE="$REPO_DIR/.qa-cache/electron" -e electron_config_cache="$REPO_DIR/.qa-cache/electron" \
    -e ELECTRON_BUILDER_CACHE="$REPO_DIR/.qa-cache/electron-builder" -e ELM_HOME="$REPO_DIR/.qa-cache/elm" \
    "node:$(tr -d 'v \n' < "$REPO_DIR/.nvmrc")" "$@"
}

# The Windows VM of twake-qa (QA_WINDOWS_VM_ENV, qa-environments/outlook): its golden disk (Windows, Windows-MCP), its
# helpers (qemu_start, vm_ssh, vm_scp, vm_shutdown) and its ports; one VM at a time (twake-qa locks it for the run)
windows_vm() {
  [ -f "${QA_WINDOWS_VM_ENV:?the QA environment of the Windows VM of twake-qa (qa-environments/outlook)}/common.sh" ] \
    || die "$QA_WINDOWS_VM_ENV/common.sh: not a QA environment of a Windows VM"
  # shellcheck source=/dev/null
  . "$QA_WINDOWS_VM_ENV/common.sh"
  APP_ARCHIVE="$REPO_DIR/dist/twake-desktop-win.tgz"
}
