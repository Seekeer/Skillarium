#!/usr/bin/env bash
# Kept for the app of 0.2.x: the commands of its "Projects" screen.
# The client itself is client/src, started by scripts/skillarium.sh.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/scripts/skillarium.sh" projects "$@"
