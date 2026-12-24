# Native Windows integration test. Run only on a disposable Windows CI account.
# Uses actual junctions and Task Scheduler; never substitutes their implementations.
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows is required.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
# A unique task name keeps an existing installation of this account untouched.
$scheduledName = 'AgentSkills-Test-' + [Guid]::NewGuid().ToString('N')
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('agent skills windows ' + [Guid]::NewGuid().ToString('N'))
$testHome = Join-Path $testRoot 'isolated profile'
$engine = Join-Path $testRoot 'engine with spaces'
$seed = Join-Path $testRoot 'controller'
$remote = Join-Path $testRoot 'catalog.git'
$consumer = Join-Path $testRoot 'client with spaces'
$savedEnvironment = @{}
foreach ($key in @('HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
                   'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
                   'SKILLARIUM_TASK_NAME', 'SKILLARIUM_NODE', 'SKILLARIUM_LIBRARY')) {
    $savedEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
}
$installedTask = $false

function Test-Assert {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function Invoke-TestGit {
    param([string]$Directory, [string[]]$Arguments)
    $output = & git -C $Directory @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Git test operation failed: $($Arguments[0])" }
    return $output
}

function Invoke-Installer {
    param([string]$Mode)
    & (Join-Path $engine 'install.ps1') -Library $consumer -Mode $Mode
    if ($LASTEXITCODE -ne 0) { throw "The client failed in $Mode mode (exit $LASTEXITCODE)." }
}

try {
    [IO.Directory]::CreateDirectory($testHome) | Out-Null
    [IO.Directory]::CreateDirectory($seed) | Out-Null
    $env:HOME = $testHome
    $env:USERPROFILE = $testHome
    $env:LOCALAPPDATA = Join-Path $testHome 'AppData/Local'
    $env:APPDATA = Join-Path $testHome 'AppData/Roaming'
    $env:SKILLARIUM_TASK_NAME = $scheduledName
    $env:SKILLARIUM_NODE = (Get-Command node -CommandType Application)[0].Source
    $env:SKILLARIUM_LIBRARY = $null
    $env:GIT_CONFIG_GLOBAL = Join-Path $testRoot 'global.gitconfig'
    [IO.File]::WriteAllText($env:GIT_CONFIG_GLOBAL, '')
    $env:GIT_CONFIG_NOSYSTEM = '1'
    $env:GIT_AUTHOR_NAME = $env:GIT_COMMITTER_NAME = 'agent-skills-test'
    $env:GIT_AUTHOR_EMAIL = $env:GIT_COMMITTER_EMAIL = 'test@example.invalid'

    foreach ($relative in @('install.ps1', 'scripts/skillarium.ps1', 'scripts/sync-hidden.vbs', 'client/runtime.txt', 'client/dist/skillarium.cjs')) {
        $destination = Join-Path $engine $relative
        [IO.Directory]::CreateDirectory((Split-Path -Parent $destination)) | Out-Null
        Copy-Item -LiteralPath (Join-Path $projectRoot $relative) -Destination $destination
    }
    foreach ($name in @('.gitattributes', 'agent-skills.json')) {
        Copy-Item -LiteralPath (Join-Path $projectRoot "templates/library/$name") -Destination $seed
    }
    $payload = Join-Path $seed 'skills/windows-ci'
    [IO.Directory]::CreateDirectory($payload) | Out-Null
    [IO.File]::WriteAllText((Join-Path $payload 'SKILL.md'), "---`nname: windows-ci`ndescription: Native Windows test`n---`nInitial")
    [IO.File]::WriteAllBytes((Join-Path $payload 'helper.ps1'), [Text.Encoding]::UTF8.GetBytes("Write-Output test`r`n"))
    $registry = @{version = 2; skills = @{'windows-ci' = @{
        source = @{kind = 'git'; url = 'https://example.invalid/offline.git'; path = '.'; ref = 'refs/heads/main'}
        auto_update = $false; revision = ('a' * 40); content_sha256 = ('b' * 64)
    }}}
    [IO.File]::WriteAllText((Join-Path $seed 'sources.json'), ($registry | ConvertTo-Json -Depth 6))
    Invoke-TestGit -Directory $seed -Arguments @('init', '-b', 'main') | Out-Null
    Invoke-TestGit -Directory $seed -Arguments @('add', '.') | Out-Null
    Invoke-TestGit -Directory $seed -Arguments @('commit', '-m', 'Native Windows fixture') | Out-Null
    Invoke-TestGit -Directory $testRoot -Arguments @('init', '--bare', '--initial-branch=main', $remote) | Out-Null
    Invoke-TestGit -Directory $seed -Arguments @('remote', 'add', 'origin', $remote) | Out-Null
    Invoke-TestGit -Directory $seed -Arguments @('push', '-u', 'origin', 'main') | Out-Null
    Invoke-TestGit -Directory $testRoot -Arguments @('clone', $remote, $consumer) | Out-Null

    # Link-only mode must exercise actual native junction creation.
    Invoke-Installer Link
    foreach ($catalog in @('.agents', '.claude')) {
        $linkPath = Join-Path $testHome "$catalog/skills/windows-ci"
        $link = Get-Item -LiteralPath $linkPath -Force
        Test-Assert ($link.LinkType -eq 'Junction') "Expected real junction: $linkPath"
        $target = [IO.Path]::GetFullPath([string]@($link.Target)[0]).TrimEnd('\')
        Test-Assert ($target -ieq (Join-Path $consumer 'skills/windows-ci')) 'Junction target differs.'
    }

    # Register a real task and inspect its definition, including quoted paths.
    $installedTask = $true
    Invoke-Installer Install
    $task = Get-ScheduledTask -TaskName $scheduledName
    $launcher = Join-Path $engine 'scripts\sync-hidden.vbs'
    Test-Assert ($task.Actions[0].Execute -ieq (Join-Path $env:SystemRoot 'System32\wscript.exe')) 'Wrong scheduled executable.'
    Test-Assert ($task.Actions[0].Arguments.Contains(('"' + $launcher + '"'))) 'Launcher path is not quoted.'
    Test-Assert ($task.Actions[0].Arguments -match '//B //NoLogo') 'Task does not run in background.'
    Test-Assert ($task.Actions[0].WorkingDirectory -eq $engine) 'Wrong task working directory.'
    # The library joined the connected ones, so the task needs no argument for it.
    Test-Assert (-not $task.Actions[0].Arguments.Contains($consumer)) 'The task is bound to one library.'
    $configured = (Get-Content -LiteralPath (Join-Path $env:APPDATA 'Skillarium\config.json') -Raw | ConvertFrom-Json).library
    Test-Assert ($configured -eq $consumer) 'The library is not connected.'
    Test-Assert ($task.Triggers[0].Repetition.Interval -eq 'PT1H') 'Task is not hourly.'
    Test-Assert ([string]$task.Principal.LogonType -eq 'Interactive') 'Unexpected task logon type.'
    Test-Assert ([string]$task.Settings.MultipleInstances -eq 'IgnoreNew') 'Overlapping runs are allowed.'
    # Do not start this task: a new login session would use the runner's real HOME.
    Disable-ScheduledTask -TaskName $scheduledName | Out-Null

    # Publication of local edits goes through pull requests: see tests/test_powershell.py.
    $installed = Join-Path $testHome '.agents/skills/windows-ci/SKILL.md'
    $helper = [IO.File]::ReadAllBytes((Join-Path $consumer 'skills/windows-ci/helper.ps1'))
    Test-Assert ([Text.Encoding]::UTF8.GetString($helper) -ceq "Write-Output test`r`n") 'Skill CRLF bytes changed.'

    [IO.File]::WriteAllText((Join-Path $seed 'skills/windows-ci/remote.txt'), 'Remote Windows update')
    Invoke-TestGit -Directory $seed -Arguments @('add', '.') | Out-Null
    Invoke-TestGit -Directory $seed -Arguments @('commit', '-m', 'Remote update') | Out-Null
    Invoke-TestGit -Directory $seed -Arguments @('push') | Out-Null
    Invoke-Installer Sync
    Test-Assert (Test-Path -LiteralPath (Join-Path $testHome '.claude/skills/windows-ci/remote.txt')) 'Remote update did not reach the junction.'

    # A foreign directory must survive a failed installation attempt.
    $foreign = Join-Path $testHome '.claude/skills/windows-ci'
    [IO.Directory]::Delete($foreign)
    [IO.Directory]::CreateDirectory($foreign) | Out-Null
    [IO.File]::WriteAllText((Join-Path $foreign 'private.txt'), 'keep')
    $failed = $false
    try { Invoke-Installer Link } catch { $failed = $true }
    Test-Assert $failed 'Foreign installation did not raise a conflict.'
    Test-Assert ([IO.File]::ReadAllText((Join-Path $foreign 'private.txt')) -eq 'keep') 'Foreign installation changed.'

    Invoke-Installer Uninstall
    $installedTask = $false
    Test-Assert (-not (Get-ScheduledTask -TaskName $scheduledName -ErrorAction SilentlyContinue)) 'Uninstall retained the task.'
    Test-Assert (Test-Path -LiteralPath $installed) 'Uninstall removed installed skills.'
    Write-Output 'VERIFIED: native Windows junctions, Git sync, task registration and uninstall.'
} finally {
    if ($installedTask) { Unregister-ScheduledTask -TaskName $scheduledName -Confirm:$false -ErrorAction Continue }
    # Remove junctions explicitly before recursive cleanup to protect targets.
    foreach ($catalog in @('.agents', '.claude')) {
        $linkPath = Join-Path $testHome "$catalog/skills/windows-ci"
        $link = Get-Item -LiteralPath $linkPath -Force -ErrorAction SilentlyContinue
        if ($link -and $link.LinkType -eq 'Junction') { [IO.Directory]::Delete($linkPath) }
    }
    foreach ($key in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnvironment[$key], 'Process')
    }
    if (Test-Path -LiteralPath $testRoot) { Remove-Item -LiteralPath $testRoot -Recurse -Force }
}
