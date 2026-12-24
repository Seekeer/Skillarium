#!/usr/bin/env bash
# Kept for the timer agent-skills.service, the server and scripts written for 0.2.x: --install|--sync-only|...
# The client itself is client/src, started by scripts/skillarium.sh.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/scripts/skillarium.sh" legacy-install "$@"
