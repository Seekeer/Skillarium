# Isolated integration check: no real skills, credentials, or user task.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('agent skills ' + [Guid]::NewGuid().ToString('N'))
# Laid out as an installed Skillarium: the engine as current, its Node.js next to it.
$engine = Join-Path $fixture 'current'
$library = Join-Path $fixture 'library'
$taskName = 'AgentSkills-Test-' + [Guid]::NewGuid().ToString('N')
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$client = Join-Path $engine 'client\dist\skillarium.cjs'
function Assert-True($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}
function Invoke-Installer($Mode) {
    & $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $engine 'install.ps1') -Mode $Mode -Library $library
    Assert-True ($LASTEXITCODE -eq 0) "Installer failed in $Mode mode."
}
$savedEnvironment = @{}
foreach ($key in @('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SKILLARIUM_TASK_NAME', 'SKILLARIUM_HOME', 'SKILLARIUM_NODE')) {
    $savedEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
}
try {
    $node = if ($env:SKILLARIUM_NODE) { $env:SKILLARIUM_NODE } else { (Get-Command node -CommandType Application)[0].Source }
    $env:HOME = $env:USERPROFILE = Join-Path $fixture 'isolated profile'
    $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
    $env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
    $env:SKILLARIUM_TASK_NAME = $taskName
    $env:SKILLARIUM_HOME = $fixture
    $env:SKILLARIUM_NODE = $null
    New-Item -ItemType Directory -Force -Path (Join-Path $engine 'scripts'), (Join-Path $engine 'client\dist'), $library | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'scripts\sync-hidden.vbs') -Destination (Join-Path $engine 'scripts')
    Copy-Item -LiteralPath (Join-Path $root 'client\runtime.txt') -Destination (Join-Path $engine 'client')
    $version = ([IO.File]::ReadAllLines((Join-Path $root 'client\runtime.txt'))[0]).Replace('node ', 'node-v')
    $runtime = Join-Path $fixture "runtime\$version"

    # The child measures the visibility of its own console, including paths with spaces.
    $probe = @'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class ConsoleProbe {
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@
$visible = [ConsoleProbe]::IsWindowVisible([ConsoleProbe]::GetConsoleWindow())
Set-Content -LiteralPath 'VISIBLE_FILE' -Value ("$visible " + ($args -join ' '))
exit EXIT_CODE
'@.Replace('VISIBLE_FILE', (Join-Path $fixture 'visible.txt').Replace("'", "''"))
    # Without Node.js the launcher in PowerShell runs; with it the client runs directly.
    foreach ($direct in @($false, $true)) {
        if ($direct) {
            New-Item -ItemType Directory -Force -Path $runtime | Out-Null
            Copy-Item -LiteralPath $node -Destination (Join-Path $runtime 'node.exe')
            # Runs the probe in the console Node.js itself was given.
            "const { spawnSync } = require('node:child_process');
process.exitCode = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', process.argv[1] + '.ps1', ...process.argv.slice(2)], { stdio: 'inherit' }).status;" |
                Set-Content -LiteralPath $client -Encoding ASCII
        }
        $target = if ($direct) { "$client.ps1" } else { Join-Path $engine 'scripts\skillarium.ps1' }
        foreach ($code in @(0, 7)) {
            $probe.Replace('EXIT_CODE', [string]$code) | Set-Content -LiteralPath $target -Encoding UTF8
            $process = Start-Process -FilePath $wscript -ArgumentList ('//B //NoLogo "' + (Join-Path $engine 'scripts\sync-hidden.vbs') + '" "C:\not connected"') -Wait -PassThru -WindowStyle Hidden
            Assert-True ($process.ExitCode -eq $code) "Launcher lost exit code $code (direct: $direct)."
            $seen = Get-Content -LiteralPath (Join-Path $fixture 'visible.txt')
            Assert-True ($seen -eq 'False legacy-install --sync-only --library C:\not connected') "Child console was visible or the arguments changed: $seen"
            Remove-Item -LiteralPath (Join-Path $fixture 'visible.txt')
        }
        Remove-Item -LiteralPath $target
    }
    Write-Output 'PASS: hidden console and exit codes 0/7, through PowerShell and directly.'

    foreach ($script in @('install.ps1', 'scripts\skillarium.ps1')) {
        Copy-Item -LiteralPath (Join-Path $root $script) -Destination (Join-Path $engine $script)
    }
    # The scheduled run starts in the real profile, not in this environment, so the
    # fixture's own client carries the task name and the isolated profile: otherwise it
    # would link skills and record bindings of this temporary library in the user's own
    # profile, where they outlive the test.
    $isolation = ''
    foreach ($key in @('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SKILLARIUM_TASK_NAME', 'SKILLARIUM_HOME')) {
        $isolation += "process.env.$key = " + (ConvertTo-Json ([Environment]::GetEnvironmentVariable($key, 'Process'))) + ";`n"
    }
    $bundle = [IO.File]::ReadAllText((Join-Path $root 'client\dist\skillarium.cjs'))
    [IO.File]::WriteAllText($client, $isolation + $bundle, (New-Object Text.UTF8Encoding($false)))
    '{"version":2,"skills":{}}' | Set-Content -LiteralPath (Join-Path $library 'sources.json') -Encoding ASCII
    Copy-Item -LiteralPath (Join-Path $root 'templates\library\agent-skills.json') -Destination $library
    & git -C $library init -q
    Assert-True ($LASTEXITCODE -eq 0) 'Cannot initialize disposable repository.'
    Invoke-Installer Sync
    Assert-True (-not (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) 'Sync recreated an absent task.'
    Invoke-Installer Install
    $task = Get-ScheduledTask -TaskName $taskName
    Assert-True ($task.Actions.Execute -like '*\wscript.exe') 'Install did not register the GUI host.'
    $before = [xml](Export-ScheduledTask -TaskName $taskName)
    $legacy = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile' -WorkingDirectory $fixture
    Set-ScheduledTask -TaskName $taskName -Action $legacy | Out-Null
    Invoke-Installer Sync
    $after = [xml](Export-ScheduledTask -TaskName $taskName)
    foreach ($section in @('Triggers', 'Principals', 'Settings', 'Actions')) {
        Assert-True ($before.Task.$section.OuterXml -eq $after.Task.$section.OuterXml) "Migration changed $section unexpectedly."
    }
    $state = Join-Path $env:LOCALAPPDATA 'agent-skills\bindings.json'
    Remove-Item -LiteralPath $state
    Start-ScheduledTask -TaskName $taskName
    $deadline = (Get-Date).AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 250
        $task = Get-ScheduledTask -TaskName $taskName
        $info = $task | Get-ScheduledTaskInfo
    } while (($task.State -eq 'Running' -or $info.LastRunTime.Year -lt 2020) -and (Get-Date) -lt $deadline)
    Assert-True ($task.State -ne 'Running' -and $info.LastTaskResult -eq 0 -and $info.LastRunTime.Year -ge 2020) 'Scheduled sync failed or timed out.'
    Assert-True (Test-Path -LiteralPath $state) 'The scheduled run did not reach the client.'
    Invoke-Installer Install
    Assert-True ((Get-ScheduledTask -TaskName $taskName).Actions.Execute -like '*\wscript.exe') 'Reinstall reverted hidden action.'
    Invoke-Installer Uninstall
    Assert-True (-not (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)) 'Uninstall kept the task.'
    Write-Output 'PASS: install, migration preserving schedule/identity/settings, scheduled sync, reinstall, uninstall.'
} finally {
    foreach ($key in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnvironment[$key], 'Process')
    }
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    $resolved = [IO.Path]::GetFullPath($fixture)
    if ($resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path $resolved -Leaf) -like 'agent skills *') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
