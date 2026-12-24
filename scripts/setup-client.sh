#!/usr/bin/env bash
# Kept for the app before 1.0: connects a library with this engine.
# The client itself is client/src, started by scripts/skillarium.sh.
exec bash "$(dirname -- "${BASH_SOURCE[0]}")/skillarium.sh" legacy-client "$@"
