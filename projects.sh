#!/usr/bin/env bash
# Kept for the app before 1.0: the commands of its "Projects" screen.
# The client itself is client/src, started by scripts/skillarium.sh.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/scripts/skillarium.sh" projects "$@"
