# Kept for the app before 1.0: the commands of its "Projects" screen.
# The client itself is client/src, started by scripts/skillarium.ps1.
& (Join-Path $PSScriptRoot 'scripts\skillarium.ps1') projects @args
exit $LASTEXITCODE
