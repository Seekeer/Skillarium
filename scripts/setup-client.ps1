# Kept for the app before 1.0: connects a library with this engine.
# The client itself is client/src, started by scripts/skillarium.ps1.
& (Join-Path $PSScriptRoot 'skillarium.ps1') legacy-client @args
exit $LASTEXITCODE
