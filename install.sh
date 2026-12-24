#!/usr/bin/env bash
# Install per-user links and an hourly systemd timer.
set -euo pipefail
# Logical path: schedules written from an installed engine keep going through current.
engine=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source "$engine/scripts/locate.sh"
split_library_arg "$@" || exit 2
set -- ${rest[@]+"${rest[@]}"}
mode=${1:---install}
usage='Usage: bash install.sh [--library <folder>] [--install|--sync-only|--link-only|--uninstall|--status|--updates]
       bash install.sh [--library <folder>] --review <skill> | --approve <skill> <commit> | --resolve <skill> <commit> keep-ours|take-upstream|merged
       bash install.sh [--library <folder>] --policy <skill> auto|confirm'
expected=1
case "$mode" in
    --install|--sync-only|--link-only|--uninstall|--status|--updates) ;;
    --review) expected=2 ;;
    --approve|--policy) expected=3 ;;
    --resolve) expected=4 ;;
    --help|-h) echo "$usage"; exit 0 ;;
    *) echo "Unknown mode: $mode" >&2; exit 2 ;;
esac
if (($# > expected || ($# < expected && expected > 1))); then echo "$usage" >&2; exit 2; fi

unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
if [[ "$mode" == --uninstall ]]; then
    systemctl --user disable --now agent-skills.timer
    # Leave skills and links available after disabling automatic updates.
    for unit in agent-skills.service agent-skills.timer; do
        if [[ -f "$unit_dir/$unit" ]] && rg_marker=$(head -n 1 "$unit_dir/$unit") &&
            [[ "$rg_marker" == '# Managed by agent-skills' ]]; then
            rm -- "$unit_dir/$unit"
        fi
    done
    systemctl --user daemon-reload
    exit 0
fi
check_config || exit 1
# Every library was disconnected (an empty list, unlike a machine never connected).
if [[ ("$mode" == --sync-only || "$mode" == --link-only) && -z "$library_arg" && -z "${SKILLARIUM_LIBRARY:-}" ]] &&
    ! is_library "$engine" && [[ $(configured_libraries | jq length) -eq 0 ]] && libraries_configured; then
    echo 'No library is connected; nothing to sync.'
    exit 0
fi
resolve_library "$library_arg" || exit 2
engine_real=$(cd -- "$engine" && pwd -P)

# Without an explicit library a synchronization covers every connected library.
explicit=false
if [[ -n "$library_arg" || -n "${SKILLARIUM_LIBRARY:-}" ]] || is_library "$engine"; then explicit=true; fi
# A disconnected library must not come back through a run that only started with it.
if [[ "$explicit" == true ]]; then command_library=$repo; else command_library=''; fi

# Opens the lock of one library clone ($1) on a new descriptor, stored in library_lock_fd.
# Returns 2 while another run holds it, 1 when the clone cannot be read (Git says why).
open_library_lock() {
    local path
    path=$(git -C "$1" rev-parse --git-path agent-skills-sync.lock) || return 1
    [[ "$path" = /* ]] || path="$1/$path"
    exec {library_lock_fd}>"$path" || return 1
    flock -n "$library_lock_fd" && return 0
    exec {library_lock_fd}>&-
    return 2
}

if [[ "$mode" != --install && "$mode" != --sync-only && "$mode" != --link-only ]]; then
    open_library_lock "$repo" || {
        (($? == 2)) || exit 1
        echo 'Another sync is running; skipped.'; exit 0
    }
fi

source "$engine/scripts/client.sh"
source "$engine/scripts/bindings.sh"
export GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=Never
export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -oBatchMode=yes -oConnectTimeout=15}"
# Client functions report their own errors; errexit stays off inside them.
case "$mode" in
    --status) show_status && exit 0; exit 1 ;;
    --updates)
        git -C "$repo" -c credential.interactive=false fetch -q --prune origin || echo 'Offline: showing known proposals.' >&2
        list_updates && exit 0; exit 1 ;;
    --review) review_update "$2" && exit 0; exit 1 ;;
    --approve) approve_update "$2" "$3" && exit 0; exit 1 ;;
    --resolve) resolve_update "$2" "$3" "$4" && exit 0; exit 1 ;;
    --policy) set_update_policy "$2" "$3" && exit 0; exit 1 ;;
esac
# Fetches and publishes one library ($1) under its own lock and records the result; its
# failure is reported without stopping the others. Returns 2 when another run holds it.
sync_library_clone() {
    local repo=$1 errors message code=0
    errors=$(mktemp) || return 1
    # Git may refuse the clone already here; it explains that in several lines.
    if ! git -C "$repo" rev-parse --git-dir >/dev/null 2>"$errors"; then
        cat -- "$errors" >&2
        write_sync_status "$repo" false "$(<"$errors")"
        echo "WARNING: Git cannot read the library ($repo)" >&2
        rm -f -- "$errors"
        return 1
    fi
    open_library_lock "$repo" || code=$?
    if ((code)); then
        rm -f -- "$errors"
        if ((code == 2)); then echo "Another sync of $repo is running; skipped."; return 2; fi
        write_sync_status "$repo" false 'Cannot open the synchronization lock.'
        return 1
    fi
    if sync_repository 2>"$errors"; then
        cat -- "$errors" >&2
        write_sync_status "$repo" true
    else
        cat -- "$errors" >&2
        message=$(grep -v '^[[:space:]]*$' "$errors" | tail -n 1)
        write_sync_status "$repo" false "${message:-Synchronization failed.}"
        echo "WARNING: ${message:-Synchronization failed.} ($repo)" >&2
        code=1
    fi
    rm -f -- "$errors"
    exec {library_lock_fd}>&-
    return "$code"
}

result=0
if [[ "$mode" != --link-only ]]; then
    targets=()
    if [[ "$explicit" == true ]]; then
        targets=("$repo")
    else
        while IFS= read -r -d '' name && IFS= read -r -d '' path && IFS= read -r -d '' url; do
            if is_library "$path" && physical=$(cd -- "$path" 2>/dev/null && pwd -P); then
                targets+=("$physical")
            else
                echo "WARNING: Library $name is unavailable: $path" >&2; result=1
            fi
        done < <(configured_rows)
    fi
    for target in ${targets[@]+"${targets[@]}"}; do
        code=0
        sync_library_clone "$target" || code=$?
        # The library given to this command alone is skipped as a whole while it is busy.
        if ((code == 2)) && [[ "$explicit" == true ]]; then exit 0; fi
        ((code != 1)) || result=1
    done
fi
# Global links and registered project bindings of all libraries follow the local choices.
enter_bindings_lock || exit 1
# A library installed by hand joins the connected ones, so the timer needs no argument and
# keeps syncing all of them. The legacy layout keeps its own line.
connected=false
while IFS= read -r -d '' name && IFS= read -r -d '' path && IFS= read -r -d '' url; do
    if is_library "$path" && [[ "$(cd -- "$path" 2>/dev/null && pwd -P)" == "$repo" ]]; then connected=true; break; fi
done < <(configured_rows)
if [[ "$mode" == --install && "$explicit" == true && "$engine_real" != "$repo" && "$connected" != true ]]; then
    configured=$(configured_libraries) || exit 1
    name=$(jq -r '.[].name' <<<"$configured" | new_library_name "$repo")
    url=$(git -C "$repo" config --get remote.origin.url 2>/dev/null) || url=''
    libraries=$(jq -c --arg n "$name" --arg p "$repo" --arg u "$url" '. + [{name: $n, path: $p, url: $u}]' <<<"$configured")
    write_skillarium_config "$libraries" || { echo 'Cannot write the Skillarium configuration.' >&2; exit 1; }
    connected=true
    echo "CONNECTED: $repo as $name"
fi
if ! { load_bindings && apply_bindings; }; then
    echo 'Some skill links could not be applied; existing files were preserved.' >&2; result=1
fi
if ! link_builtin_skills; then
    echo 'Some built-in skills could not be linked; existing files were preserved.' >&2; result=1
fi
if ((result)); then exit "$result"; fi
if [[ "$mode" != --install && "$mode" != --sync-only ]]; then exit 0; fi

# Legacy layout (this engine inside the library): once Skillarium is installed, the timer
# runs its current engine instead, and the engine files can leave the library.
runner=$engine
if [[ "$engine_real" == "$repo" && -z "${SKILLARIUM_NO_BRIDGE:-}" ]]; then
    source "$engine/scripts/bridge.sh"
    if bridged=$(skillarium_bridge "$repo"); then runner=$bridged; fi
fi
# Quote systemd ExecStart syntax, including its percent and dollar expansion.
# Connected libraries come from the configuration; a library given only to this command
# is passed on, and the legacy layout keeps its old line.
exec_start="/usr/bin/bash $(unit_quote "$runner/install.sh")"
narrow=false
if [[ ( "$runner" != "$engine" || "$engine_real" != "$repo" ) && "$connected" != true ]]; then
    exec_start+=" --library $(unit_quote "$repo")"
    # A sync of a library given only to this command must not narrow the timer to it.
    [[ "$engine_real" == "$repo" ]] || narrow=true
fi
exec_start+=' --sync-only'
write_service() {
    cat >"$unit_dir/agent-skills.service" <<EOF
# Managed by agent-skills
[Unit]
Description=Synchronize personal agent skills
[Service]
Type=oneshot
ExecStart=$exec_start
TimeoutStartSec=5min
EOF
}
if [[ "$mode" == --sync-only ]]; then
    # Scheduled runs move an existing managed timer to the bridged engine, nothing else.
    service="$unit_dir/agent-skills.service"
    if [[ "$narrow" != true && -f "$service" && $(head -n 1 "$service") == '# Managed by agent-skills' ]] &&
        ! grep -qxF "ExecStart=$exec_start" "$service"; then
        write_service && systemctl --user daemon-reload && echo "Hourly sync now runs $runner"
    fi
    exit 0
fi
for unit in agent-skills.service agent-skills.timer; do
    if [[ -e "$unit_dir/$unit" ]] &&
        [[ $(head -n 1 "$unit_dir/$unit") != '# Managed by agent-skills' ]]; then
        echo "Existing unmanaged unit preserved: $unit_dir/$unit" >&2; exit 1
    fi
done
mkdir -p -- "$unit_dir"
write_service
cat >"$unit_dir/agent-skills.timer" <<'EOF'
# Managed by agent-skills
[Unit]
Description=Synchronize personal agent skills every hour
[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=2min
[Install]
WantedBy=timers.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now agent-skills.timer
echo 'Installed. Inspect: systemctl --user status agent-skills.timer'
