# Skillarium engine manager and bootstrap for Windows (Windows PowerShell 5.1).
#
#   & ([scriptblock]::Create((irm https://github.com/Seekeer/Skillarium/releases/latest/download/skillarium.ps1))) client -Library <url>
#   skillarium status | self-update [-Channel stable|beta] | rollback | install [-Version <v>]
#
# The engine of each release lives in %LOCALAPPDATA%\Skillarium\versions\<version>\;
# current is a junction that schedules and the skillarium command always go through.
# Two previous versions are kept for rollback. Engines after 0.2.x run under a Node.js of
# their own; this version brings it before it hands over to one. Keep this file ASCII.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$releases = if ($env:SKILLARIUM_RELEASES) { $env:SKILLARIUM_RELEASES } else { 'https://github.com/Seekeer/Skillarium/releases' }
$api = if ($env:SKILLARIUM_API) { $env:SKILLARIUM_API } else { 'https://api.github.com/repos/Seekeer/Skillarium' }
$nodeSite = if ($env:SKILLARIUM_NODE_DIST) { $env:SKILLARIUM_NODE_DIST } else { 'https://nodejs.org/dist' }
$root = if ($env:SKILLARIUM_HOME) { $env:SKILLARIUM_HOME } else { Join-Path $env:LOCALAPPDATA 'Skillarium' }
$keep = 2
$versionPattern = '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$'

function Show-Usage {
    @'
Usage: skillarium <command>
  status                         engine version, channel, library format and mode
  self-update [-Channel C]       install the newest release of the channel (stable|beta)
  rollback                       return to the previous version and skip the current one
  install [-Version V] [-Channel C]
                                 install a release (first installation or a fixed version)
  enable-updates | disable-updates
                                 hourly self-update task (machines without the app)
  client ...                     connect a library; another URL adds one more (skillarium client -Help)
  libraries                      connected libraries, their order, sync state and name conflicts
  libraries order <library>...   put these libraries first: an earlier one wins a skill name
  prefer <skill> <library>|auto  take this library's copy of a skill on this machine
  disconnect <library> [--force] remove a library's links and connection; its clone stays
  updates                        pending updates of external skills and conflicts
                                 (updates, review, approve, resolve, policy, add take
                                 --library <name>; default: the first library)
  review <skill>                 what an update changes (diff, versions, conflict copy)
  approve <skill> <commit>       accept exactly the reviewed result
  resolve <skill> <commit> keep-ours|take-upstream|merged
                                 settle a conflict
  policy <skill> auto|confirm    take compatible updates automatically or confirm each
  add <folder|link> [--policy auto|confirm]
                                 add a skill: an own folder, or a link to a repository,
                                 a skill folder or its SKILL.md (skillarium add --help)
'@
}

function Compare-SkillariumVersion {
    param([string]$A, [string]$B)
    $ap = ''; $bp = ''
    if ($A.Contains('-')) { $ap = $A.Substring($A.IndexOf('-') + 1); $A = $A.Substring(0, $A.IndexOf('-')) }
    if ($B.Contains('-')) { $bp = $B.Substring($B.IndexOf('-') + 1); $B = $B.Substring(0, $B.IndexOf('-')) }
    $x = $A.Split('.'); $y = $B.Split('.')
    for ($i = 0; $i -lt 3; $i++) {
        $left = [long]$x[$i]; $right = [long]$y[$i]
        if ($left -ne $right) { if ($left -lt $right) { return -1 } else { return 1 } }
    }
    if ($ap -ceq $bp) { return 0 }
    if (-not $ap) { return 1 }
    if (-not $bp) { return -1 }
    $x = $ap.Split('.'); $y = $bp.Split('.')
    for ($i = 0; $i -lt [Math]::Max($x.Count, $y.Count); $i++) {
        if ($i -ge $x.Count) { return -1 }
        if ($i -ge $y.Count) { return 1 }
        if ($x[$i] -ceq $y[$i]) { continue }
        $xn = $x[$i] -match '^[0-9]+$'; $yn = $y[$i] -match '^[0-9]+$'
        if ($xn -and $yn) { if ([long]$x[$i] -lt [long]$y[$i]) { return -1 } else { return 1 } }
        if ($xn) { return -1 }
        if ($yn) { return 1 }
        if ([string]::CompareOrdinal($x[$i], $y[$i]) -lt 0) { return -1 } else { return 1 }
    }
    return 0
}

function Get-CurrentVersion {
    $file = Join-Path $root 'current\VERSION'
    if (Test-Path -LiteralPath $file) { return (Get-Content -LiteralPath $file -Raw).Trim() }
    return $null
}

function Get-Channel {
    $file = Join-Path $root 'channel'
    if (Test-Path -LiteralPath $file) {
        $value = (Get-Content -LiteralPath $file -Raw).Trim()
        if ($value -in @('stable', 'beta')) { return $value }
    }
    return 'stable'
}

function Write-Text {
    param([string]$Path, [string]$Text)
    [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
}

function Get-ConfigPath { Join-Path $env:APPDATA 'Skillarium\config.json' }

# Every library this machine uses: all connected ones, plus SKILLARIUM_LIBRARY when it is a
# folder outside them (a name there means one of the connected libraries).
function Get-LibraryPaths {
    $entries = @()
    $config = Get-ConfigPath
    if (Test-Path -LiteralPath $config) {
        $value = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $value.libraries) { $entries = @($value.libraries | Where-Object { $_.path }) }
        elseif ($value.library) { $entries = @([pscustomobject]@{ name = ''; path = [string]$value.library }) }
    }
    $paths = @($entries | ForEach-Object { [string]$_.path })
    $override = $env:SKILLARIUM_LIBRARY
    if ($override -and -not ($override -notmatch '[\\/:]' -and @($entries | Where-Object { $_.name -ceq $override }).Count) -and
        $paths -notcontains $override) {
        $paths += $override
    }
    return $paths
}

# Highest format of the library working tree and its shared branch; $null without a library.
function Get-LibraryFormat {
    param([string]$Library)
    if (-not $Library -or -not (Test-Path -LiteralPath (Join-Path $Library 'agent-skills.json'))) { return $null }
    $texts = @(Get-Content -LiteralPath (Join-Path $Library 'agent-skills.json') -Raw -Encoding UTF8)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $shared = (& git -C $Library show '@{upstream}:agent-skills.json' 2>$null) -join "`n"
        if ($LASTEXITCODE -eq 0) { $texts += $shared }
    } finally { $ErrorActionPreference = $previous }
    $best = $null
    foreach ($text in $texts) {
        try { $value = ($text | ConvertFrom-Json).format } catch { continue }
        if ($null -eq $value) { $value = 1 }
        if (($value -is [int] -or $value -is [long]) -and $value -ge 1 -and ($null -eq $best -or $value -gt $best)) { $best = [int]$value }
    }
    return $best
}

function Enter-UpdateLock {
    [IO.Directory]::CreateDirectory((Join-Path $root 'versions')) | Out-Null
    try {
        $script:lockStream = [IO.File]::Open((Join-Path $root '.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    } catch { throw 'Another Skillarium update is running.' }
}

function Read-Feed {
    param([string]$Channel, [string]$Version)
    if ($Version) {
        if ($Version -notmatch $versionPattern) { throw "Invalid version: $Version" }
        $folder = "$releases/download/v$Version"
    } elseif ($Channel -eq 'beta') {
        $items = Invoke-RestMethod -UseBasicParsing -Uri "$api/releases?per_page=20" -Headers @{ Accept = 'application/vnd.github+json' }
        $release = @($items | Where-Object { -not $_.draft }) | Select-Object -First 1
        if (-not $release) { throw 'No Skillarium releases published.' }
        $folder = "$releases/download/$($release.tag_name)"
    } else {
        $folder = "$releases/latest/download"
    }
    # feed.json describes its own release. Since engines need Node.js, latest.json names the
    # last release without it, for the clients that cannot bring one; before 0.9.0 it is alone.
    $url = "$folder/feed.json"
    try { $content = (Invoke-WebRequest -UseBasicParsing -Uri $url).Content } catch [Net.WebException] {
        if (-not $_.Exception.Response -or [int]$_.Exception.Response.StatusCode -ne 404) { throw }
        $url = "$folder/latest.json"
        $content = (Invoke-WebRequest -UseBasicParsing -Uri $url).Content
    }
    # Release assets come as application/octet-stream: Content is then a byte array.
    $document = if ($content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($content) } else { [string]$content }
    $feed = $document | ConvertFrom-Json
    $entry = $feed.engine.windows
    if ([string]$feed.version -notmatch $versionPattern -or ($Version -and $feed.version -ne $Version) -or -not $entry -or
        [string]$entry.sha512 -notmatch '^[0-9a-f]{128}$' -or $null -eq $feed.format.max) {
        throw "Invalid release feed: $url"
    }
    $min = if ($null -ne $feed.format.min) { [int]$feed.format.min } else { 1 }
    return [pscustomobject]@{ Version = [string]$feed.version; Min = $min; Max = [int]$feed.format.max
        Url = [string]$entry.url; Sha512 = [string]$entry.sha512; Size = [long]$entry.size; Document = $document }
}

# A release is installed only when it understands every connected library.
function Test-Compatible {
    param($Feed)
    $ok = $true
    foreach ($library in @(Get-LibraryPaths)) {
        $format = Get-LibraryFormat $library
        if ($null -eq $format) { continue }
        if ($format -gt $Feed.Max) {
            Write-Warning "Skillarium $($Feed.Version) supports library format up to $($Feed.Max); the library has $format ($library). Skipped."
            $ok = $false
        } elseif ($format -lt $Feed.Min) {
            Write-Warning "Skillarium $($Feed.Version) needs library format $($Feed.Min) or newer; the library has $format ($library). Skipped."
            $ok = $false
        }
    }
    return $ok
}

function Get-Release {
    param($Feed)
    $target = Join-Path $root "versions\$($Feed.Version)"
    if (Test-Path -LiteralPath (Join-Path $target 'VERSION')) { return }
    $incoming = Join-Path $root ('versions\.incoming-' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($incoming) | Out-Null
    try {
        $archive = Join-Path $incoming 'engine.zip'
        Invoke-WebRequest -UseBasicParsing -Uri $Feed.Url -OutFile $archive
        $size = (Get-Item -LiteralPath $archive).Length
        $digest = (Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash.ToLowerInvariant()
        if ($size -ne $Feed.Size -or $digest -ne $Feed.Sha512) { throw "Checksum mismatch for $($Feed.Url); nothing changed." }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $engine = Join-Path $incoming 'engine'
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $engine)
        $unpacked = Join-Path $engine 'VERSION'
        if (-not (Test-Path -LiteralPath $unpacked) -or (Get-Content -LiteralPath $unpacked -Raw).Trim() -ne $Feed.Version) {
            throw "Broken archive: $($Feed.Url)"
        }
        # The feed stays with the version, like on Linux.
        Write-Text (Join-Path $engine 'release.json') $Feed.Document
        if (Test-Path -LiteralPath $target) { [IO.Directory]::Delete($target, $true) }
        [IO.Directory]::Move($engine, $target)
    } finally {
        if (Test-Path -LiteralPath $incoming) { [IO.Directory]::Delete($incoming, $true) }
    }
}

# Brings a file to its end, from where an interrupted run stopped.
function Receive-File {
    param([string]$Url, [string]$File)
    $have = if (Test-Path -LiteralPath $File) { (Get-Item -LiteralPath $File).Length } else { [long]0 }
    $request = [Net.WebRequest]::Create($Url)
    $request.Timeout = $request.ReadWriteTimeout = 30000
    if ($have) { $request.AddRange([long]$have) }
    try { $response = $request.GetResponse() } catch [Net.WebException] {
        # 416: nothing is left to download.
        if ($have -and $_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 416) { return }
        throw
    }
    try {
        if ([int]$response.StatusCode -ne 206) { $have = 0 }
        $target = [IO.File]::Open($File, $(if ($have) { 'Append' } else { 'Create' }))
        try {
            $response.GetResponseStream().CopyTo($target)
            if ($response.ContentLength -ge 0 -and $target.Length -lt $have + $response.ContentLength) { throw 'the connection was interrupted' }
        } finally { $target.Dispose() }
    } finally { $response.Dispose() }
}

function Test-Sha256 {
    param([string]$File, [string]$Hash)
    return (Test-Path -LiteralPath $File) -and (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Hash
}

# Not with &: that tries the Windows shell next, whose window waits for an answer nobody sees.
function Get-NodeVersion {
    param([string]$Program)
    $info = New-Object Diagnostics.ProcessStartInfo $Program, '--version'
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    try { $process = [Diagnostics.Process]::Start($info) } catch { return $_.Exception.Message }
    $text = $process.StandardOutput.ReadToEnd().Trim()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { return "exit code $($process.ExitCode)" }
    return $text
}

# Brings the Node.js an installed version is pinned to (client\runtime.txt), so that this one
# stays current until the next can really run. False: there is none for this system. In
# runtime\ <archive>.part is a download the next run continues, and node-v<version> appears
# only after its program has started here; one that no longer does (damaged, forbidden) is
# replaced. The caller holds the update lock.
function Install-Node {
    param([string]$Version)
    $engine = Join-Path $root "versions\$Version"
    $file = Join-Path $engine 'client\runtime.txt'
    if (-not (Test-Path -LiteralPath $file)) { return $true }
    $pins = @{}
    foreach ($line in [IO.File]::ReadAllLines($file)) { $key, $value = $line.Split(' '); $pins[$key] = $value }
    $hash = $pins['win-x64.zip']
    if (-not $hash -or -not [Environment]::Is64BitOperatingSystem) {
        Write-Warning "Skillarium $Version has no Node.js for this Windows. Skipped."
        return $false
    }
    $node = 'v' + $pins['node']
    $name = "node-$node-win-x64"
    $runtime = Join-Path $root 'runtime'
    $target = Join-Path $runtime "node-$node"
    if ((Get-NodeVersion (Join-Path $target 'node.exe')) -eq $node) { return $true }
    [IO.Directory]::CreateDirectory($runtime) | Out-Null
    $part = Join-Path $runtime "$name.zip.part"
    $incoming = Join-Path $runtime '.incoming'
    # Not Remove-Item: Windows PowerShell 5.1 fails on paths with 8.3 names (C:\Users\LONGNA~1).
    Get-ChildItem -LiteralPath $runtime -Filter '*.part' | Where-Object { $_.Name -ne "$name.zip.part" } | ForEach-Object { [IO.File]::Delete($_.FullName) }
    if (Test-Path -LiteralPath $incoming) { [IO.Directory]::Delete($incoming, $true) }
    $refusal = "Skillarium $Version needs Node.js $node, which {0}. Nothing changed; the next self-update tries again."
    if (-not (Test-Sha256 $part $hash)) {
        Write-Host "Downloading $name.zip (once per Node.js version)..."
        $reasons = @()
        foreach ($url in @("$releases/download/v$Version/$name.zip", "$nodeSite/$node/$name.zip")) {
            try { Receive-File $url $part; $reasons = @(); break } catch { $reasons += "$url - $($_.Exception.Message)" }
        }
        if ($reasons) { throw ($refusal -f "cannot be downloaded ($($reasons -join '; '))") }
        if (-not (Test-Sha256 $part $hash)) {
            [IO.File]::Delete($part)
            throw ($refusal -f 'came with a wrong checksum')
        }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Directory]::CreateDirectory($incoming) | Out-Null
    try {
        $archive = [IO.Compression.ZipFile]::OpenRead($part)
        try {
            foreach ($item in @('node.exe', 'LICENSE')) {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$name/$item"), (Join-Path $incoming $item))
            }
        } finally { $archive.Dispose() }
        $answer = Get-NodeVersion (Join-Path $incoming 'node.exe')
        if ($answer -ne $node) { throw ($refusal -f "does not start on this computer ($answer)") }
        if (Test-Path -LiteralPath $target) { [IO.Directory]::Delete($target, $true) }
        [IO.Directory]::Move($incoming, $target)
    } finally {
        if (Test-Path -LiteralPath $incoming) { [IO.Directory]::Delete($incoming, $true) }
    }
    [IO.File]::Delete($part)
    return $true
}

# Removes a junction itself, never the folder it points to.
function Remove-Junction {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) { [IO.Directory]::Delete($Path, $false) }
}

function Set-Current {
    param([string]$Version)
    $next = Join-Path $root 'current.new'
    $current = Join-Path $root 'current'
    Remove-Junction $next
    # mklink, unlike New-Item in Windows PowerShell 5.1, accepts 8.3 names in the path.
    $output = & cmd.exe /d /c mklink /J "$next" "$(Join-Path $root "versions\$Version")" 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Cannot create $next`: $output" }
    Remove-Junction $current
    [IO.Directory]::Move($next, $current)
    $history = Join-Path $root 'history'
    $lines = @()
    if (Test-Path -LiteralPath $history) { $lines = @(Get-Content -LiteralPath $history | Where-Object { $_ -and $_ -ne $Version }) }
    Write-Text $history ((@($lines) + $Version) -join "`n")
}

function Get-History {
    $history = Join-Path $root 'history'
    if (-not (Test-Path -LiteralPath $history)) { return @() }
    $lines = @(Get-Content -LiteralPath $history | Where-Object { $_ })
    [array]::Reverse($lines)
    return $lines
}

function Remove-OldVersions {
    $current = Get-CurrentVersion
    $kept = @(Get-History | Where-Object { $_ -ne $current } | Select-Object -First $keep)
    foreach ($folder in Get-ChildItem -LiteralPath (Join-Path $root 'versions') -Directory) {
        if ($folder.Name -eq $current -or $kept -contains $folder.Name -or $folder.Name.StartsWith('.')) { continue }
        [IO.Directory]::Delete($folder.FullName, $true)
    }
    $history = Join-Path $root 'history'
    $remaining = @(Get-History | Where-Object { $_ -eq $current -or $kept -contains $_ })
    [array]::Reverse($remaining)
    Write-Text $history ($remaining -join "`n")
}

function Install-Command {
    $bin = Join-Path $root 'bin'
    [IO.Directory]::CreateDirectory($bin) | Out-Null
    $script = Join-Path $root 'current\scripts\skillarium.ps1'
    $text = "@echo off`r`nrem Managed by Skillarium`r`nset `"SKILLARIUM_HOME=$root`"`r`n" +
        "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`" %*`r`n"
    [IO.File]::WriteAllText((Join-Path $bin 'skillarium.cmd'), $text, [Text.Encoding]::ASCII)
    # A custom SKILLARIUM_HOME (tests, portable setups) leaves the user PATH alone.
    if ($env:SKILLARIUM_HOME) { return }
    # The raw registry value keeps %VARIABLE% references; the .NET API would expand them.
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
        $path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $parts = @(if ($path) { $path.Split(';') | Where-Object { $_ } })
        if ($parts -contains $bin) { return }
        $key.SetValue('Path', ((@($parts) + $bin) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)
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
    Write-Output "Added $bin to the user PATH; new terminals find skillarium."
}

$updateTask = if ($env:SKILLARIUM_UPDATE_TASK) { $env:SKILLARIUM_UPDATE_TASK } else {
    'Skillarium-Update-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value }

# The task runs the hidden launcher of the installed engine: powershell.exe -WindowStyle Hidden
# would flash its console. An engine without the launcher (after a rollback) runs PowerShell itself.
function New-UpdateAction {
    $launcher = Join-Path $root 'current\scripts\update-hidden.vbs'
    if (Test-Path -LiteralPath $launcher -PathType Leaf) {
        return New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument "//B //NoLogo `"$launcher`"" -WorkingDirectory $root
    }
    $script = Join-Path $root 'current\scripts\skillarium.ps1'
    $arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" self-update"
    return New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Argument $arguments
}

# After a self-update or rollback the task's action follows the installed engine, keeping its
# schedule: a task of an older engine moves to the hidden launcher, and back when a rollback
# installs an engine without it. A missing task stays missing (the app updates such machines).
function Repair-UpdateTask {
    $task = Get-ScheduledTask -TaskName $updateTask -ErrorAction SilentlyContinue
    if (-not $task) { return }
    $action = New-UpdateAction
    if ($task.Actions.Count -eq 1 -and $task.Actions[0].Execute -eq $action.Execute -and
        $task.Actions[0].Arguments -eq $action.Arguments -and [string]$task.Actions[0].WorkingDirectory -eq [string]$action.WorkingDirectory) { return }
    Set-ScheduledTask -TaskName $updateTask -Action $action | Out-Null
    if ($action.Execute -like '*wscript.exe') { Write-Output "Self-update task now runs hidden: $updateTask" }
    else { Write-Output "Self-update task runs PowerShell directly for this engine: $updateTask" }
}

# Hourly self-update for machines without the app (the app updates itself and its engine).
function Enable-Updates {
    $action = New-UpdateAction
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(30) -RepetitionInterval (New-TimeSpan -Hours 1)
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
    Register-ScheduledTask -TaskName $updateTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Update the Skillarium engine hourly.' -Force | Out-Null
    Write-Output "Hourly Skillarium self-update enabled: $updateTask"
}

function Disable-Updates {
    if (Get-ScheduledTask -TaskName $updateTask -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $updateTask -Confirm:$false
    }
    Write-Output 'Skillarium self-update disabled.'
}

function Read-Options {
    param([object[]]$Arguments, [string[]]$Names)
    $options = @{}
    for ($i = 0; $i -lt $Arguments.Count; $i++) {
        $name = ([string]$Arguments[$i]).TrimStart('-')
        $match = $Names | Where-Object { $_ -eq $name }
        if (-not $match -or $i + 1 -ge $Arguments.Count) { throw "Unknown or incomplete option: $($Arguments[$i])" }
        $options[$match] = [string]$Arguments[++$i]
    }
    return $options
}

function Invoke-Install {
    param([object[]]$Arguments)
    $options = Read-Options $Arguments @('Version', 'Channel')
    $channel = if ($options.Channel) { $options.Channel } else { Get-Channel }
    if ($channel -notin @('stable', 'beta')) { throw "Unknown channel: $channel" }
    Enter-UpdateLock
    $feed = Read-Feed -Channel $channel -Version $options.Version
    if (-not (Test-Compatible $feed)) { throw "Skillarium $($feed.Version) cannot read this library; nothing installed." }
    Get-Release $feed
    if (-not (Install-Node $feed.Version)) { throw "Skillarium $($feed.Version) cannot run here; nothing installed." }
    Set-Current $feed.Version
    Write-Text (Join-Path $root 'channel') $channel
    [IO.File]::Delete((Join-Path $root 'skip')) # not Remove-Item, see Install-Node
    Install-Command
    Remove-OldVersions
    Write-Output "INSTALLED: Skillarium $($feed.Version) in $(Join-Path $root 'current')"
}

function Invoke-SelfUpdate {
    param([object[]]$Arguments)
    $options = Read-Options $Arguments @('Channel')
    $channel = if ($options.Channel) { $options.Channel } else { Get-Channel }
    if ($channel -notin @('stable', 'beta')) { throw "Unknown channel: $channel" }
    Enter-UpdateLock
    Write-Text (Join-Path $root 'channel') $channel
    $current = Get-CurrentVersion
    $feed = Read-Feed -Channel $channel
    if ($current -and (Compare-SkillariumVersion $feed.Version $current) -le 0) {
        Write-Output "Up to date: Skillarium $current ($channel)"; return
    }
    $skip = Join-Path $root 'skip'
    if ((Test-Path -LiteralPath $skip) -and (Get-Content -LiteralPath $skip -Raw).Trim() -eq $feed.Version) {
        Write-Warning "Skillarium $($feed.Version) was rolled back; skipped until a newer release."; return
    }
    if (-not (Test-Compatible $feed)) { return }
    Get-Release $feed
    if (-not (Install-Node $feed.Version)) { return }
    Set-Current $feed.Version
    Remove-OldVersions
    Write-Output "UPDATED: Skillarium $(if ($current) { $current } else { 'none' }) -> $($feed.Version)"
}

# Python 3.9 or newer as a command with its arguments; nothing when there is none. Candidates
# are run, not judged by their folder: WindowsApps holds the Store stubs and also the launcher
# of the Python install manager, which must not download a Python just because it is asked.
function Find-Python {
    $setting = 'PYTHON_MANAGER_AUTOMATIC_INSTALL'
    $saved = [Environment]::GetEnvironmentVariable($setting)
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        [Environment]::SetEnvironmentVariable($setting, 'false')
        foreach ($candidate in @(@('py', '-3'), @('python'), @('python3'))) {
            $arguments = @($candidate | Select-Object -Skip 1)
            foreach ($found in @(Get-Command $candidate[0] -CommandType Application -All -ErrorAction SilentlyContinue)) {
                # An alias left by a removed package cannot be started at all; that is an exception.
                try { $text = & $found.Source @arguments --version 2>&1 | Out-String } catch { continue }
                if ($LASTEXITCODE -eq 0 -and $text -match '(?m)^Python (\d+\.\d+)' -and [version]$Matches[1] -ge [version]'3.9') {
                    return @($found.Source) + $arguments
                }
            }
        }
    } finally {
        $ErrorActionPreference = $previous
        [Environment]::SetEnvironmentVariable($setting, $saved)
    }
}

function Invoke-Rollback {
    Enter-UpdateLock
    $current = Get-CurrentVersion
    if (-not $current) { throw 'Skillarium is not installed.' }
    $skipFile = Join-Path $root 'skip'
    $skipped = if (Test-Path -LiteralPath $skipFile) { (Get-Content -LiteralPath $skipFile -Raw).Trim() } else { '' }
    # A version rolled back before is not a target either.
    $previous = Get-History | Where-Object { $_ -ne $current -and $_ -ne $skipped -and (Test-Path -LiteralPath (Join-Path $root "versions\$_\VERSION")) } |
        Select-Object -First 1
    if (-not $previous) { throw 'No previous version to roll back to.' }
    if (-not (Install-Node $previous)) { throw "Skillarium $previous cannot run here; nothing changed." }
    Write-Text (Join-Path $root 'skip') $current
    Set-Current $previous
    Write-Output "ROLLED BACK: Skillarium $current -> $previous; $current is skipped until a newer release"
    try { Repair-UpdateTask } catch { Write-Warning "Self-update task unchanged: $($_.Exception.Message)" }
}

function Show-SkillariumStatus {
    $current = Get-CurrentVersion
    Write-Output "Skillarium: $(if ($current) { $current } else { 'not installed' }) ($(Get-Channel)) in $root"
    $versions = Join-Path $root 'versions'
    if (Test-Path -LiteralPath $versions) {
        Write-Output "Installed versions: $((Get-ChildItem -LiteralPath $versions -Directory | Where-Object { -not $_.Name.StartsWith('.') } | ForEach-Object Name) -join ' ')"
    }
    $skip = Join-Path $root 'skip'
    if (Test-Path -LiteralPath $skip) { Write-Output "Skipped after rollback: $((Get-Content -LiteralPath $skip -Raw).Trim())" }
    $libraries = @(Get-LibraryPaths)
    if (-not $libraries.Count) { Write-Output 'Library: not configured'; return }
    $supported = $null
    $locate = Join-Path $root 'current\scripts\locate.ps1'
    if (Test-Path -LiteralPath $locate) {
        $line = Select-String -LiteralPath $locate -Pattern '^\$supportedFormat = (\d+)' | Select-Object -First 1
        if ($line) { $supported = [int]$line.Matches[0].Groups[1].Value }
    }
    foreach ($library in $libraries) {
        $format = Get-LibraryFormat $library
        $mode = if ($null -ne $format -and $null -ne $supported -and $format -gt $supported) { 'read-only (update Skillarium)' } else { 'normal' }
        Write-Output "Library: $library; format $(if ($null -ne $format) { $format } else { 'unknown' }), engine supports $(if ($supported) { $supported } else { 'unknown' }); mode: $mode"
    }
}

$command = if ($args.Count) { [string]$args[0] } else { 'help' }
$rest = @(if ($args.Count -gt 1) { $args[1..($args.Count - 1)] })
$code = 0
try {
    switch ($command) {
        'status' { Show-SkillariumStatus }
        'self-update' {
            Invoke-SelfUpdate $rest
            try { Repair-UpdateTask } catch { Write-Warning "Self-update task unchanged: $($_.Exception.Message)" }
        }
        'rollback' { Invoke-Rollback }
        'install' { Invoke-Install $rest }
        'enable-updates' { Enable-Updates }
        'disable-updates' { Disable-Updates }
        'client' {
            if (-not (Get-CurrentVersion)) { Invoke-Install @() }
            if ($script:lockStream) { $script:lockStream.Dispose(); $script:lockStream = $null }
            & (Join-Path $root 'current\scripts\setup-client.ps1') @rest
            $code = $LASTEXITCODE
        }
        { $_ -in @('libraries', 'disconnect', 'prefer') } {
            if (-not (Get-CurrentVersion)) { throw 'Skillarium is not installed: skillarium install.' }
            $projectArgs = @($rest)
            if ($command -eq 'libraries') {
                if ($rest.Count -and $rest[0] -eq 'order' -and $rest.Count -ge 2) { $projectArgs = @('order') + @($rest | Select-Object -Skip 1) }
                elseif ($rest.Count) { throw 'Usage: skillarium libraries [order <library>...]' }
                else { $projectArgs = @('libraries') }
            } elseif ($command -eq 'disconnect') {
                if ($rest.Count -lt 1 -or $rest.Count -gt 2) { throw 'Usage: skillarium disconnect <library> [--force]' }
                $projectArgs = @('disconnect') + @($rest)
            } else {
                if ($rest.Count -ne 2) { throw 'Usage: skillarium prefer <skill> <library>|auto' }
                $projectArgs = @('prefer') + @($rest)
            }
            if ($script:lockStream) { $script:lockStream.Dispose(); $script:lockStream = $null }
            & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass `
                -File (Join-Path $root 'current\projects.ps1') @projectArgs
            $code = $LASTEXITCODE
        }
        { $_ -in @('updates', 'review', 'approve', 'resolve', 'policy') } {
            # The library's update review lives in the installer: the first connected library,
            # or the one given with --library <name>.
            if (-not (Get-CurrentVersion)) { throw 'Skillarium is not installed: skillarium install.' }
            $libraryName = $null
            $index = [Array]::IndexOf([string[]]@($rest), '--library')
            if ($index -ge 0) {
                if ($index + 1 -ge $rest.Count) { throw '--library needs a library name.' }
                $libraryName = [string]$rest[$index + 1]
                $rest = @(for ($i = 0; $i -lt $rest.Count; $i++) { if ($i -ne $index -and $i -ne $index + 1) { $rest[$i] } })
            }
            $positional = @{ updates = @(); review = @('Skill'); approve = @('Skill', 'Commit'); resolve = @('Skill', 'Commit', 'Strategy')
                policy = @('Skill', 'Policy') }[$command]
            if ($rest.Count -ne $positional.Count) {
                throw "Usage: skillarium $command$(-join ($positional | ForEach-Object { ' <' + $_.ToLower() + '>' }))"
            }
            if ($command -eq 'resolve' -and $rest[2] -notin @('keep-ours', 'take-upstream', 'merged')) {
                throw 'The strategy is keep-ours, take-upstream or merged.'
            }
            if ($command -eq 'policy' -and $rest[1] -notin @('auto', 'confirm')) { throw 'The policy is auto or confirm.' }
            $installerArgs = @('-Mode', ($command.Substring(0, 1).ToUpper() + $command.Substring(1)))
            for ($i = 0; $i -lt $positional.Count; $i++) { $installerArgs += @(('-' + $positional[$i]), [string]$rest[$i]) }
            if ($libraryName) { $installerArgs += @('-Library', $libraryName) }
            if ($script:lockStream) { $script:lockStream.Dispose(); $script:lockStream = $null }
            & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass `
                -File (Join-Path $root 'current\install.ps1') @installerArgs
            $code = $LASTEXITCODE
        }
        'add' {
            $python = @(Find-Python)
            if (-not $python.Count) { throw 'skillarium add needs Python 3.9 or newer (python.org or winget install Python.Python.3.12).' }
            if (-not (Get-CurrentVersion)) { Invoke-Install @() }
            if ($script:lockStream) { $script:lockStream.Dispose(); $script:lockStream = $null }
            $pythonArgs = @($python | Select-Object -Skip 1)
            # The messages are Russian. Read by a program (an agent), not a console, Python would write
            # them in the ANSI code page and stop at the first letter it does not have.
            $previousEncoding = [Console]::OutputEncoding
            $pythonEncoding = $env:PYTHONIOENCODING
            try {
                [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
                $env:PYTHONIOENCODING = 'utf-8'
                & $python[0] @pythonArgs (Join-Path $root 'current\server\manage.py') add @rest
                $code = $LASTEXITCODE
            } finally {
                [Console]::OutputEncoding = $previousEncoding
                $env:PYTHONIOENCODING = $pythonEncoding
            }
        }
        { $_ -in @('help', '--help', '-h', '-Help') } { Show-Usage }
        default { Show-Usage; $code = 2 }
    }
} catch {
    # One plain line, not a wrapped error record.
    [Console]::Error.WriteLine("skillarium: $($_.Exception.Message)")
    if ($env:SKILLARIUM_DEBUG) { [Console]::Error.WriteLine($_.ScriptStackTrace) }
    $code = 1
} finally {
    if ($script:lockStream) { $script:lockStream.Dispose() }
}
# Run from a file: an exit code. Run from memory (irm | scriptblock): exit would close the
# user's PowerShell window, so the code is left in $LASTEXITCODE instead.
if ($PSCommandPath) { exit $code }
$global:LASTEXITCODE = $code
