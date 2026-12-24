# Kept for the app of 0.2.x: the commands of its "Projects" screen.
# The client itself is client/src, started by scripts/skillarium.ps1.
& (Join-Path $PSScriptRoot 'scripts\skillarium.ps1') projects @args
exit $LASTEXITCODE
