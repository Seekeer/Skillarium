#!/usr/bin/env bash
# Skillarium for Linux x64: bootstrap and launcher of the client.
#
#   curl -fsSL https://github.com/Seekeer/Skillarium/releases/latest/download/skillarium.sh | bash -s -- client --library <url>
#
# As a file of an engine it hands its arguments to client/dist/skillarium.cjs under the
# Node.js that engine is pinned to (client/runtime.txt). Only the first installation finds no
# Node.js and downloads it here; an update brings the next one before it switches
# (ensureRuntime in client/src/engine.ts, which also describes the files in runtime/).
# Run from a pipe it uses the installed engine, or the newest release.
# Everything else is in client/src.
set -euo pipefail

releases=${SKILLARIUM_RELEASES:-https://github.com/Seekeer/Skillarium/releases}
client=client/dist/skillarium.cjs
engine=''
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    # The logical path: schedules and links written by the client keep going through current.
    engine=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
fi
home=${SKILLARIUM_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/skillarium}
if [[ -z "${SKILLARIUM_HOME:-}" && -n "$engine" && -d "${engine%/*}/versions" ]]; then home=${engine%/*}; fi

die() { echo "ERROR: $*" >&2; exit 1; }

# Sets node to the Node.js of an engine ($1): from the release the engine came from, else
# from nodejs.org.
find_node() {
    local engine=$1 version digest archive incoming url answer
    node=${SKILLARIUM_NODE:-}
    [[ -z "$node" ]] || return 0
    version=v$(sed -n 's/^node //p' "$engine/client/runtime.txt")
    digest=$(sed -n 's/^linux-x64\.tar\.gz //p' "$engine/client/runtime.txt")
    node="$home/runtime/node-$version/node"
    [[ ! -x "$node" ]] || return 0
    [[ "$(uname -m)" == x86_64 ]] || die "Skillarium supports Linux x64 only, not $(uname -m)"
    archive="node-$version-linux-x64.tar.gz"
    echo "Downloading $archive (once per Node.js version)..." >&2
    mkdir -p -- "$home/runtime"
    exec 3>"$home/.lock"
    "$engine/client/dist/flock" || die 'another Skillarium update is running'
    incoming="$home/runtime/.incoming"
    # Left by a run that was killed.
    rm -rf -- "$incoming"
    mkdir -- "$incoming"
    url="${SKILLARIUM_NODE_DIST:-https://nodejs.org/dist}/$version/$archive"
    if { [[ -f "$engine/VERSION" ]] &&
            curl -fsSL --retry 2 -o "$incoming/archive" "$releases/download/v$(<"$engine/VERSION")/$archive" 2>/dev/null; } ||
        curl -fsSL --retry 2 -o "$incoming/archive" "$url"; then
        if echo "$digest  $incoming/archive" | sha256sum -c --quiet - >/dev/null 2>&1 && mkdir -- "$incoming/node" &&
            tar -xzf "$incoming/archive" -C "$incoming/node" --strip-components=1 "node-$version-linux-x64/bin/node" "node-$version-linux-x64/LICENSE" &&
            mv -- "$incoming/node/bin/node" "$incoming/node/node" && rmdir -- "$incoming/node/bin"; then
            answer=$("$incoming/node/node" --version 2>&1) || true
            if [[ "$answer" != "$version" ]]; then rm -rf -- "$incoming"; die "Node.js $version does not start on this computer: $answer"; fi
            mv -T -- "$incoming/node" "$home/runtime/node-$version"
        fi
        rm -rf -- "$incoming"
        [[ -x "$node" ]] || die "checksum mismatch or broken archive: $archive; nothing changed"
        exec 3>&-
        return 0
    fi
    rm -rf -- "$incoming"
    die "cannot download $url"
}

if [[ -n "$engine" && -f "$engine/$client" ]]; then
    find_node "$engine"
    exec "$node" "$engine/$client" "$@"
fi

# From a pipe: standard input is this script, so nothing below may read it.
if [[ -f "$home/current/$client" ]]; then
    find_node "$home/current"
    "$node" "$home/current/$client" "$@" </dev/null
    exit
elif [[ -f "$home/current/VERSION" ]]; then
    # An engine before 1.0 is Bash itself.
    bash "$home/current/scripts/skillarium.sh" "$@" </dev/null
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
if [[ -f "$temporary/engine/$client" ]]; then
    find_node "$temporary/engine"
    "$node" "$temporary/engine/$client" "$@" </dev/null || code=$?
else
    bash "$temporary/engine/scripts/skillarium.sh" "$@" </dev/null || code=$?
fi
exit "$code"
