# Isolated integration check: no real skills, credentials, or user task.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('agent skills ' + [Guid]::NewGuid().ToString('N'))
# Laid out as an installed Skillarium: the engine as current.
$engine = Join-Path $fixture 'current'
$library = Join-Path $fixture 'library'
$taskName = 'AgentSkills-Test-' + [Guid]::NewGuid().ToString('N')
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$client = Join-Path $engine 'client\dist\skillarium.exe'
function Assert-True($Condition, $Message) {
    if (-not $Condition) { throw $Message }
}
# Puts a program made of this C# into the place of the client.
function New-Client($Source) {
    if (Test-Path -LiteralPath $client) { Remove-Item -LiteralPath $client }
    Add-Type -TypeDefinition $Source -OutputAssembly $client -OutputType ConsoleApplication
}
function Invoke-Installer($Mode) {
    & $powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $engine 'install.ps1') -Mode $Mode -Library $library
    Assert-True ($LASTEXITCODE -eq 0) "Installer failed in $Mode mode."
}
$savedEnvironment = @{}
foreach ($key in @('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SKILLARIUM_TASK_NAME', 'SKILLARIUM_HOME')) {
    $savedEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
}
try {
    $env:HOME = $env:USERPROFILE = Join-Path $fixture 'isolated profile'
    $env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
    $env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
    $env:SKILLARIUM_TASK_NAME = $taskName
    $env:SKILLARIUM_HOME = $fixture
    New-Item -ItemType Directory -Force -Path (Join-Path $engine 'scripts'), (Join-Path $engine 'client\dist'), $library | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'scripts\sync-hidden.vbs') -Destination (Join-Path $engine 'scripts')

    # A client that measures the visibility of its own console, including paths with spaces.
    $literal = { param($text) '@"' + $text.Replace('"', '""') + '"' }
    New-Client @"
using System;
using System.IO;
using System.Runtime.InteropServices;
public class ConsoleProbe {
    [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    public static int Main(string[] args) {
        string folder = $(& $literal $fixture);
        File.WriteAllText(Path.Combine(folder, "visible.txt"), IsWindowVisible(GetConsoleWindow()) + " " + string.Join(" ", args));
        return int.Parse(File.ReadAllText(Path.Combine(folder, "code.txt")));
    }
}
"@
    foreach ($code in @(0, 7)) {
        [IO.File]::WriteAllText((Join-Path $fixture 'code.txt'), [string]$code)
        $process = Start-Process -FilePath $wscript -ArgumentList ('//B //NoLogo "' + (Join-Path $engine 'scripts\sync-hidden.vbs') + '" "C:\not connected"') -Wait -PassThru -WindowStyle Hidden
        Assert-True ($process.ExitCode -eq $code) "Launcher lost exit code $code."
        $seen = Get-Content -LiteralPath (Join-Path $fixture 'visible.txt')
        Assert-True ($seen -eq 'False legacy-install --sync-only --library C:\not connected') "The console was visible or the arguments changed: $seen"
        Remove-Item -LiteralPath (Join-Path $fixture 'visible.txt')
    }
    Write-Output 'PASS: hidden console and exit codes 0/7.'

    foreach ($script in @('install.ps1', 'scripts\skillarium.ps1')) {
        Copy-Item -LiteralPath (Join-Path $root $script) -Destination (Join-Path $engine $script)
    }
    # The scheduled run starts in the real profile, not in this environment, so in place of the
    # client stands a program that carries the task name and the isolated profile and starts
    # the client with them: otherwise it would link skills and record bindings of this
    # temporary library in the user's own profile, where they outlive the test.
    $real = Join-Path $engine 'client\dist\real.exe'
    Copy-Item -LiteralPath (Join-Path $root 'client\dist\skillarium.exe') -Destination $real
    $isolation = ''
    $env:SKILLARIUM_ENGINE = $engine
    foreach ($key in @('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SKILLARIUM_TASK_NAME', 'SKILLARIUM_HOME', 'SKILLARIUM_ENGINE')) {
        $isolation += "        Environment.SetEnvironmentVariable(`"$key`", $(& $literal ([Environment]::GetEnvironmentVariable($key, 'Process'))));`n"
    }
    $env:SKILLARIUM_ENGINE = $null
    New-Client @"
using System;
using System.Diagnostics;
public class Isolated {
    public static int Main() {
$isolation
        string line = Environment.CommandLine;
        int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
        var client = Process.Start(new ProcessStartInfo($(& $literal $real), end < 0 ? "" : line.Substring(end)) { UseShellExecute = false });
        client.WaitForExit();
        return client.ExitCode;
    }
}
"@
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
