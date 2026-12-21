#!/usr/bin/env bash

# Uncomment for debugging purposes:
# set -eux

APP_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
RESOURCES_DIR="$APP_DIR/resources"
ICONS_DATABASE_DIR="$HOME/.local/share/icons/hicolor"
DESKTOP_DATABASE_DIR="$HOME/.local/share/applications"
MIME_DATABASE_DIR="$HOME/.local/share/mime"
CUSTOM_ICON_DIR="$ICONS_DATABASE_DIR/scalable/mimetypes"
CUSTOM_MIME_DIR="$MIME_DATABASE_DIR/packages"
COZY_NOTE_MIME_TYPE_ICON_FILENAME="text-x-cozy-note.svg"
COZY_NOTE_MIME_TYPE_DECLARATION_FILENAME="vnd.cozy.note+markdown.xml"

function isCozyNoteMimeTypeDeclared() {
    # does our MIME type declaration file exist in the MIME database folder?
    [[ -f "$CUSTOM_MIME_DIR/$COZY_NOTE_MIME_TYPE_DECLARATION_FILENAME" ]] && return

    false
}

function copyCozyNoteMimeTypeIcon() {
    # make sure the `scalable` mimetypes folder exists
    mkdir -p "$CUSTOM_ICON_DIR"
    # copy our custom icon file
    cp "$RESOURCES_DIR/$COZY_NOTE_MIME_TYPE_ICON_FILENAME" "$CUSTOM_ICON_DIR/$COZY_NOTE_MIME_TYPE_ICON_FILENAME"
    # rebuild the local icons cache with force (-f) and ignore them index (-t) options
    gtk-update-icon-cache -f -t "$ICONS_DATABASE_DIR"
}

function declareCozyNoteMimeType() {
    # make sure the `packages` folder exists
    mkdir -p "$CUSTOM_MIME_DIR"
    # copy our MIME type declaration file
    cp "$RESOURCES_DIR/$COZY_NOTE_MIME_TYPE_DECLARATION_FILENAME" "$CUSTOM_MIME_DIR/$COZY_NOTE_MIME_TYPE_DECLARATION_FILENAME"
    # rebuild the local MIME database to make sure our new type is known
    update-mime-database $MIME_DATABASE_DIR
}

# For Desktop to be declared as the default application to open Cozy Notes on
# linux, we need to declare the custom MIME type via an xml file in the system
# or local MIME database folder.
# We chose the local database at `~/.local/share/mime` since it doesn't require
# root priviledges.
#
# To avoid overwriting modifications made by the user to the type once declared,
# we don't overwrite the file if it exists.
if ! isCozyNoteMimeTypeDeclared; then
    copyCozyNoteMimeTypeIcon
    declareCozyNoteMimeType
fi

UNPRIVILEGED_USERNS_ENABLED=$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)
APPARMOR_RESTRICTS_USERNS=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)

function isSandboxBlockedByAppArmor() {
    [[ $APPARMOR_RESTRICTS_USERNS == 1 ]] || return

    # Processes without an AppArmor profile are always restricted. Those with a
    # profile need its `userns` rule: we assume that it is there, as we ask for it
    # in the documentation. The app inherits the profile of this script, if there
    # is one for the AppImage.
    [[ $(cat /proc/self/attr/current 2>/dev/null) == unconfined ]]
}

# The Chromium app included in recent electron releases use a new kernel feature
# to manage sandboxes and those electron releases also forcibly enable the usage
# of sandboxes.
# However, this feature called "unprivileged user namespaces" is considered a
# security risk by Debian and so the feature is disabled on Debian and all other
# distributions using its custom kernel.
# This prevents the app from starting and so the only way for our users to use
# Cozy Desktop is for us to manually disable the Chromium sandbox at runtime.
#
# Ubuntu 24.04 and later restrict the same feature with AppArmor instead. The app
# is told about it, as an AppArmor profile can bring the sandbox back.
SANDBOX_ARG=""
# The variable could be inherited from a previous instance of the app
unset TWAKE_DESKTOP_SANDBOX
if [[ $UNPRIVILEGED_USERNS_ENABLED == 0 ]]; then
    SANDBOX_ARG="--no-sandbox"
elif isSandboxBlockedByAppArmor; then
    SANDBOX_ARG="--no-sandbox"
    export TWAKE_DESKTOP_SANDBOX="blocked"
fi

# XXX: SANDBOX_ARG is passed even when it is empty, as the app relies on the
# number of arguments to find the note to open.
exec "$APP_DIR/twakedesktop-bin" "$SANDBOX_ARG" "$@"
