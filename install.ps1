# Kept for the server, for tasks and for scripts written for versions before 0.9.1: -Mode Install|Sync|Link|Uninstall|Status|...
# The client itself is client/src, started by scripts/skillarium.ps1.
& (Join-Path $PSScriptRoot 'scripts\skillarium.ps1') legacy-install @args
exit $LASTEXITCODE
