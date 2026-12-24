# Skillarium for Windows: bootstrap and launcher of the client.
#
#   & ([scriptblock]::Create((irm https://github.com/Seekeer/Skillarium/releases/latest/download/skillarium.ps1))) client -Library <url>
#
# As a file of an engine it hands its arguments to client\dist\skillarium.cjs under the
# Node.js that engine is pinned to (client\runtime.txt). Only the first installation finds no
# Node.js and downloads it here; an update brings the next one before it switches
# (ensureRuntime in client\src\engine.ts, which also describes the files in runtime\).
# Run from memory it uses the installed engine, or the newest release.
# Everything else is in client\src. Windows PowerShell 5.1; keep this file ASCII.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # the progress bar slows downloads down tenfold
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$arguments = [string[]]@($args)
$releases = if ($env:SKILLARIUM_RELEASES) { $env:SKILLARIUM_RELEASES } else { 'https://github.com/Seekeer/Skillarium/releases' }
$engine = if ($PSScriptRoot) { Split-Path -Parent $PSScriptRoot } else { $null }
$root = if ($env:SKILLARIUM_HOME) { $env:SKILLARIUM_HOME }
    elseif ($engine -and (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $engine) 'versions'))) { Split-Path -Parent $engine }
    else { Join-Path $env:LOCALAPPDATA 'Skillarium' }

function Get-VerifiedFile {
    param([string[]]$Urls, [string]$File, [Security.Cryptography.HashAlgorithm]$Algorithm, [string]$Hash)
    for ($i = 0; $i -lt $Urls.Count; $i++) {
        try { Invoke-WebRequest -UseBasicParsing -Uri $Urls[$i] -OutFile $File; break }
        catch { if ($i -eq $Urls.Count - 1) { throw "Cannot download $($Urls[$i]): $($_.Exception.Message)" } }
    }
    # Not Get-FileHash: started from PowerShell 7, Windows PowerShell inherits its module path and loses that command.
    $digest = [BitConverter]::ToString($Algorithm.ComputeHash([IO.File]::ReadAllBytes($File))).Replace('-', '')
    if ($digest -ne $Hash) { throw "Checksum mismatch for $($Urls[0]); nothing changed." }
}

# The Node.js of an engine: from the release the engine came from, else from nodejs.org.
function Get-Node {
    param([string]$Engine)
    if ($env:SKILLARIUM_NODE) { return $env:SKILLARIUM_NODE }
    $pins = @{}
    foreach ($line in [IO.File]::ReadAllLines((Join-Path $Engine 'client\runtime.txt'))) {
        $name, $value = $line.Split(' ')
        $pins[$name] = $value
    }
    $version = 'v' + $pins['node']
    $folder = Join-Path $root "runtime\node-$version"
    $node = Join-Path $folder 'node.exe'
    if (Test-Path -LiteralPath $node -PathType Leaf) { return $node }
    $archive = "node-$version-win-x64.zip"
    [Console]::Error.WriteLine("Downloading $archive (once per Node.js version)...")
    $site = if ($env:SKILLARIUM_NODE_DIST) { $env:SKILLARIUM_NODE_DIST } else { 'https://nodejs.org/dist' }
    $urls = @("$site/$version/$archive")
    $release = Join-Path $Engine 'VERSION'
    if (Test-Path -LiteralPath $release) { $urls = @("$releases/download/v$([IO.File]::ReadAllText($release).Trim())/$archive") + $urls }
    $incoming = Join-Path $root 'runtime\.incoming'
    [IO.Directory]::CreateDirectory($root) | Out-Null
    try { $lock = [IO.File]::Open((Join-Path $root '.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { throw 'Another Skillarium update is running.' }
    try {
        # Left by a run that was killed.
        if (Test-Path -LiteralPath $incoming) { [IO.Directory]::Delete($incoming, $true) }
        [IO.Directory]::CreateDirectory((Join-Path $incoming 'node')) | Out-Null
        $file = Join-Path $incoming $archive
        Get-VerifiedFile -Urls $urls -File $file -Algorithm ([Security.Cryptography.SHA256]::Create()) -Hash $pins['win-x64.zip']
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($file)
        try {
            foreach ($name in @('node.exe', 'LICENSE')) {
                $entry = $zip.GetEntry("node-$version-win-x64/$name")
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $incoming "node\$name"))
            }
        } finally { $zip.Dispose() }
        $answer = try { & (Join-Path $incoming 'node\node.exe') --version } catch { $_.Exception.Message }
        if ($answer -ne $version) { throw "Node.js $version does not start on this computer: $answer" }
        [IO.Directory]::Move((Join-Path $incoming 'node'), $folder)
    } finally {
        if (Test-Path -LiteralPath $incoming) { [IO.Directory]::Delete($incoming, $true) }
        $lock.Dispose()
    }
    return $node
}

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
    Get-VerifiedFile -Urls @([string]$entry.url) -File $archive -Algorithm ([Security.Cryptography.SHA512]::Create()) -Hash ([string]$entry.sha512)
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

$code = 0
$temporary = $null
$client = 'client\dist\skillarium.cjs'
$current = Join-Path $root 'current'
$installed = Test-Path -LiteralPath (Join-Path $current 'VERSION')
try {
    if (-not $engine -or -not (Test-Path -LiteralPath (Join-Path $engine $client))) { $engine = $current }
    if (-not $installed -and -not (Test-Path -LiteralPath (Join-Path $engine $client))) {
        $temporary = Join-Path ([IO.Path]::GetTempPath()) ('skillarium-' + [Guid]::NewGuid().ToString('N'))
        $engine = Get-BootstrapEngine $temporary
    }
    # In a variable: each PowerShell breaks quotes, empty arguments and trailing backslashes of programs in its own way.
    if (Test-Path -LiteralPath (Join-Path $engine $client)) {
        $program = Get-Node $engine
        $start = @(Join-Path $engine $client)
        $env:SKILLARIUM_ARGUMENTS = ConvertTo-Json -InputObject $arguments -Compress
    } else {
        # An engine before 1.0 is PowerShell itself: names of parameters go to it as names, all the rest as literals.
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
