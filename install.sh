#!/usr/bin/env bash
# Kept for the timer agent-skills.service, the server and scripts written for versions before 0.9.1: --install|--sync-only|...
# The client itself is client/src, started by scripts/skillarium.sh.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/scripts/skillarium.sh" legacy-install "$@"
