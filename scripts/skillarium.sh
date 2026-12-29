#!/usr/bin/env bash
# Skillarium for Linux: bootstrap and launcher of the client.
#
#   curl -fsSL https://github.com/Seekeer/Skillarium/releases/latest/download/skillarium.sh | bash -s -- client --library <url>
#
# As a file of an engine it hands its arguments to client/dist/skillarium-<machine>. On its
# own, from a pipe or downloaded, it uses the installed engine, or the newest release.
# Everything else is in client/src.
set -euo pipefail

releases=${SKILLARIUM_RELEASES:-https://github.com/Seekeer/Skillarium/releases}
client=client/dist/skillarium-$(uname -m)

die() { echo "ERROR: $*" >&2; exit 1; }

if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    # The logical path: schedules and links written by the client keep going through current.
    engine=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
    if [[ -f "$engine/install.sh" ]]; then
        [[ -x "$engine/$client" ]] || die "Skillarium has no client for this machine: $engine/$client"
        exec "$engine/$client" "$@"
    fi
fi

# From a pipe standard input is this script, so nothing below may read it.
# An engine before 0.9.1 is Bash itself.
run() {
    local engine=$1
    shift
    if [[ -x "$engine/$client" ]]; then "$engine/$client" "$@" </dev/null
    elif [[ -f "$engine/scripts/client.sh" ]]; then bash "$engine/scripts/skillarium.sh" "$@" </dev/null
    else die "Skillarium has no client for this machine ($(uname -m))"; fi
}

current=${SKILLARIUM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/skillarium}/current
if [[ -x "$current/$client" || -f "$current/scripts/client.sh" ]]; then
    run "$current" "$@"
    exit
fi
temporary=$(mktemp -d)
trap 'rm -rf -- "$temporary"' EXIT
feed=$(curl -fsSL --retry 2 "$releases/latest/download/feed.json" | tr -d '\r\n') || die "cannot read $releases/latest/download/feed.json"
# The feed is written by release/build_engine.py: "engine" comes first, its entries are flat.
entry=$(grep -o '"engine": *{.*' <<<"$feed" | grep -o '"linux": *{[^}]*}' | head -n 1) || entry=''
url=$(sed -n 's/.*"url": *"\([^"]*\)".*/\1/p' <<<"$entry")
digest=$(sed -n 's/.*"sha512": *"\([0-9a-f]*\)".*/\1/p' <<<"$entry")
[[ -n "$url" && ${#digest} -eq 128 ]] || die "invalid release feed: $releases/latest/download/feed.json"
curl -fsSL --retry 2 -o "$temporary/engine.tar.gz" "$url" || die "download failed: $url"
echo "$digest  $temporary/engine.tar.gz" | sha512sum -c --quiet - >/dev/null 2>&1 || die "checksum mismatch for $url; nothing changed"
mkdir -- "$temporary/engine"
tar -xzf "$temporary/engine.tar.gz" -C "$temporary/engine"
# This engine only installs the real one, the same release or the one asked for.
code=0
run "$temporary/engine" "$@" || code=$?
exit "$code"
