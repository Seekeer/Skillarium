# Skillarium for Windows: bootstrap and launcher of the client.
#
#   & ([scriptblock]::Create((irm https://github.com/Seekeer/Skillarium/releases/latest/download/skillarium.ps1))) client -Library <url>
#
# As a file of an engine it hands its arguments to client\dist\skillarium.exe. On its own,
# from memory or downloaded, it uses the installed engine, or the newest release. Everything
# else is in client\src. Windows PowerShell 5.1; keep this file ASCII.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # the progress bar slows downloads down tenfold
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$arguments = [string[]]@($args)
$releases = if ($env:SKILLARIUM_RELEASES) { $env:SKILLARIUM_RELEASES } else { 'https://github.com/Seekeer/Skillarium/releases' }
$engine = if ($PSScriptRoot) { Split-Path -Parent $PSScriptRoot }
if ($engine -and -not (Test-Path -LiteralPath (Join-Path $engine 'install.ps1'))) { $engine = $null }
$root = if ($env:SKILLARIUM_HOME) { $env:SKILLARIUM_HOME }
    elseif ($engine -and (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $engine) 'versions'))) { Split-Path -Parent $engine }
    else { Join-Path $env:LOCALAPPDATA 'Skillarium' }

# The newest release, unpacked into a temporary folder: it only installs the real one.
function Get-BootstrapEngine {
    param([string]$Folder)
    $url = "$releases/latest/download/feed.json"
    $content = (Invoke-WebRequest -UseBasicParsing -Uri $url).Content
    # Release assets come as application/octet-stream: Content is then a byte array.
    if ($content -is [byte[]]) { $content = [Text.Encoding]::UTF8.GetString($content) }
    $entry = ($content | ConvertFrom-Json).engine.windows
    if (-not $entry -or [string]$entry.sha512 -notmatch '^[0-9a-f]{128}$') { throw "Invalid release feed: $url" }
    [IO.Directory]::CreateDirectory($Folder) | Out-Null
    $archive = Join-Path $Folder 'engine.zip'
    try { Invoke-WebRequest -UseBasicParsing -Uri $entry.url -OutFile $archive }
    catch { throw "Cannot download $($entry.url): $($_.Exception.Message)" }
    # Not Get-FileHash: started from PowerShell 7, Windows PowerShell inherits its module path and loses that command.
    $digest = [BitConverter]::ToString([Security.Cryptography.SHA512]::Create().ComputeHash([IO.File]::ReadAllBytes($archive))).Replace('-', '')
    if ($digest -ne $entry.sha512) { throw "Checksum mismatch for $($entry.url); nothing changed." }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, (Join-Path $Folder 'engine'))
    return (Join-Path $Folder 'engine')
}

function Add-ToUserPath {
    param([string]$Folder)
    # The raw registry value keeps %VARIABLE% references; the .NET API would expand them.
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
        $path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $parts = @(if ($path) { $path.Split(';') | Where-Object { $_ } })
        if ($parts -contains $Folder) { return }
        $key.SetValue('Path', ((@($parts) + $Folder) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)
    } finally { $key.Close() }
    # Tell Explorer, so terminals it starts see the new PATH.
    if (-not ('Skillarium.Environment' -as [type])) {
        Add-Type -Namespace Skillarium -Name Environment -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
'@
    }
    $result = [UIntPtr]::Zero
    [Skillarium.Environment]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) | Out-Null
    Write-Host "Added $Folder to the user PATH; new terminals find skillarium."
}

# A client of its own, or the scripts of an engine before 0.9.1.
function Test-Engine {
    param([string]$Folder)
    return (Test-Path -LiteralPath (Join-Path $Folder $client)) -or (Test-Path -LiteralPath (Join-Path $Folder 'scripts\client.ps1'))
}

$code = 0
$temporary = $null
$client = 'client\dist\skillarium.exe'
$current = Join-Path $root 'current'
$installed = Test-Path -LiteralPath (Join-Path $current 'VERSION')
try {
    if ($engine) {
        if (-not (Test-Engine $engine)) {
            throw "The client of Skillarium is missing: $(Join-Path $engine $client). An antivirus may have removed it. Allow it there and install Skillarium again."
        }
    } elseif ($installed -and (Test-Engine $current)) {
        $engine = $current
    } else {
        $temporary = Join-Path ([IO.Path]::GetTempPath()) ('skillarium-' + [Guid]::NewGuid().ToString('N'))
        $engine = Get-BootstrapEngine $temporary
    }
    # In a variable: each PowerShell breaks quotes, empty arguments and trailing backslashes of programs in its own way.
    if (Test-Path -LiteralPath (Join-Path $engine $client)) {
        $program = Join-Path $engine $client
        $start = @()
        $env:SKILLARIUM_ARGUMENTS = ConvertTo-Json -InputObject $arguments -Compress
    } else {
        # An engine before 0.9.1 is PowerShell itself: names of parameters go to it as names, all the rest as literals.
        $program = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $start = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
            '$command = $env:SKILLARIUM_ARGUMENTS; Remove-Item Env:SKILLARIUM_ARGUMENTS; Invoke-Expression $command; exit $LASTEXITCODE')
        $words = @(Join-Path $engine 'scripts\skillarium.ps1') + $arguments | ForEach-Object {
            if ($_ -match '\A-[A-Za-z][A-Za-z0-9-]*:?\z') { $_ }
            else { "'" + [Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($_) + "'" }
        }
        $env:SKILLARIUM_ARGUMENTS = '& ' + ($words -join ' ')
    }
    try { & $program @start } finally { Remove-Item Env:SKILLARIUM_ARGUMENTS -ErrorAction SilentlyContinue }
    $code = $LASTEXITCODE
    # A custom SKILLARIUM_HOME (tests, portable setups) leaves the user PATH alone.
    if (-not $env:SKILLARIUM_HOME -and (-not $installed -or $arguments[0] -eq 'install') -and (Test-Path -LiteralPath (Join-Path $root 'bin\skillarium.cmd'))) {
        Add-ToUserPath (Join-Path $root 'bin')
    }
} catch {
    # One plain line, not a wrapped error record.
    [Console]::Error.WriteLine("ERROR: $($_.Exception.Message)")
    if ($env:SKILLARIUM_DEBUG) { [Console]::Error.WriteLine($_.ScriptStackTrace) }
    $code = 1
} finally {
    if ($temporary -and (Test-Path -LiteralPath $temporary)) { [IO.Directory]::Delete($temporary, $true) }
}
# Run from a file: an exit code. Run from memory (irm | scriptblock): exit would close the
# user's PowerShell window, so the code is left in $LASTEXITCODE instead.
if ($PSCommandPath) { exit $code }
$global:LASTEXITCODE = $code
