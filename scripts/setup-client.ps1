# Kept for the app of 0.2.x: connects a library with this engine.
# The client itself is client/src, started by scripts/skillarium.ps1.
& (Join-Path $PSScriptRoot 'skillarium.ps1') legacy-client @args
exit $LASTEXITCODE
