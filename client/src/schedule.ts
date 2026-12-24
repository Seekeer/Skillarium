// Hourly runs: Task Scheduler on Windows, systemd user timers on Linux. Schedules call
// files of the installed engine through "current" (scripts/*.vbs, install.sh,
// scripts/skillarium.sh), the same ones as the clients before 1.0: a schedule survives
// updates and rollbacks in both directions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Failure, homeDir, isFile, randomId, run, silent, system32, windows, type Output } from './system.ts';

// --- Windows -------------------------------------------------------------------------

interface Action {
  command: string;
  arguments: string;
  folder: string;
}

let sid = '';
async function userSid(): Promise<string> {
  const text = sid || (await run(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'])).stdout.toString('latin1');
  sid = /S-1-[\d-]+/.exec(text)?.[0] ?? '';
  if (!sid) throw new Failure('Cannot read the identity of the current user.');
  return sid;
}

/** The environment names keep tests (and side-by-side installations) off the user's own tasks. */
const syncTask = async (): Promise<string> => process.env.SKILLARIUM_TASK_NAME || `AgentSkills-Hourly-${await userSid()}`;
const updateTask = async (): Promise<string> => process.env.SKILLARIUM_UPDATE_TASK || `Skillarium-Update-${await userSid()}`;

const schtasks = async (...args: string[]): Promise<number> => (await run(system32('schtasks.exe'), args)).code;

const escapeXml = (text: string): string => text.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);
const unescapeXml = (text: string): string => text
  .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex: string, code: string) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
  .replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[name]!);

function actionsXml(action: Action): string {
  return `<Actions Context="Author">
    <Exec>
      <Command>${escapeXml(action.command)}</Command>
      <Arguments>${escapeXml(action.arguments)}</Arguments>${action.folder ? `
      <WorkingDirectory>${escapeXml(action.folder)}</WorkingDirectory>` : ''}
    </Exec>
  </Actions>`;
}

export function readActions(xml: string): Action[] {
  return [...xml.matchAll(/<Exec\b[^>]*>([\s\S]*?)<\/Exec>/g)].map(([, body = '']) => {
    const value = (name: string): string => unescapeXml(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(body)?.[1] ?? '');
    return { command: value('Command'), arguments: value('Arguments'), folder: value('WorkingDirectory') };
  });
}

/**
 * Definition of a task as Task Scheduler stores it; null when there is none. The output of
 * schtasks /Query is not used: it loses letters outside the console code page.
 */
async function taskXml(name: string): Promise<string | null> {
  if (await schtasks('/Query', '/TN', name) !== 0) return null;
  const bytes = fs.readFileSync(system32(path.join('Tasks', name)));
  return bytes.toString(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
}

async function registerTask(name: string, xml: string): Promise<void> {
  const file = path.join(os.tmpdir(), `skillarium-task-${randomId(8)}.xml`);
  fs.writeFileSync(file, Buffer.from(`\uFEFF${xml}`, 'utf16le'));
  try {
    const code = await schtasks('/Create', '/TN', name, '/XML', file, '/F');
    if (code !== 0) throw new Failure(`Task Scheduler refused the task ${name} (exit ${code}).`);
  } finally { fs.rmSync(file, { force: true }); }
}

/** The same definition New-ScheduledTask* of PowerShell gave the clients before 1.0. */
async function createTask(name: string, description: string, action: Action, delayMinutes: number, limitMinutes: number): Promise<void> {
  const start = new Date(Date.now() + delayMinutes * 60_000);
  const two = (value: number): string => String(value).padStart(2, '0');
  const boundary = `${start.getFullYear()}-${two(start.getMonth() + 1)}-${two(start.getDate())}`
    + `T${two(start.getHours())}:${two(start.getMinutes())}:${two(start.getSeconds())}`;
  await registerTask(name, `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${escapeXml(description)}</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT1H</Interval>
        <StopAtDurationEnd>true</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${boundary}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${await userSid()}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT${limitMinutes}M</ExecutionTimeLimit>
    <IdleSettings>
      <Duration>PT10M</Duration>
      <WaitTimeout>PT1H</WaitTimeout>
      <StopOnIdleEnd>true</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <UseUnifiedSchedulingEngine>true</UseUnifiedSchedulingEngine>
  </Settings>
  ${actionsXml(action)}
</Task>
`);
}

/** Points an existing task at this action, keeping its schedule, account and settings. */
async function moveTask(name: string, action: Action): Promise<boolean> {
  const xml = await taskXml(name);
  if (xml === null) return false;
  const actions = readActions(xml);
  const [first] = actions;
  if (actions.length === 1 && first && first.command === action.command && first.arguments === action.arguments
    && first.folder === action.folder) return false;
  await registerTask(name, xml.replace(/<Actions\b[\s\S]*<\/Actions>/, () => actionsXml(action)));
  return true;
}

function hiddenAction(launcher: string, folder: string, argument = ''): Action {
  const host = system32('wscript.exe');
  if (!isFile(host)) throw new Failure('Windows Script Host is required for background synchronization.');
  return { command: host, arguments: `//B //NoLogo "${launcher}"${argument && ` "${argument}"`}`, folder };
}

/** An engine without the hidden launcher (before 0.1.5, after a rollback) runs PowerShell itself. */
function updateAction(home: string): Action {
  const launcher = path.join(home, 'current', 'scripts', 'update-hidden.vbs');
  if (isFile(launcher)) return hiddenAction(launcher, home);
  return {
    command: system32('WindowsPowerShell\\v1.0\\powershell.exe'),
    arguments: '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass '
      + `-File "${path.join(home, 'current', 'scripts', 'skillarium.ps1')}" self-update`,
    folder: '',
  };
}

// --- Linux ----------------------------------------------------------------------------

const unitFolder = (): string => path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config'), 'systemd', 'user');
const SYNC_MARKER = '# Managed by agent-skills';
const UPDATE_MARKER = '# Managed by Skillarium self-update';

/** A value for a systemd unit line: quoted, with \, ", % and $ escaped. */
export function unitQuote(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&').replace(/[%$]/g, '$&$&')}"`;
}

const firstLine = (file: string): string => fs.readFileSync(file, 'utf8').split('\n')[0] ?? '';
const isManaged = (file: string, marker: string): boolean => isFile(file) && firstLine(file) === marker;

async function systemctl(output: Output, ...args: string[]): Promise<void> {
  const result = await run('systemctl', ['--user', ...args]);
  const words = `${result.stdout}${result.stderr}`.trim();
  if (words) output.err(words);
  if (result.code !== 0) throw new Failure(`systemctl --user ${args[0]} failed (exit ${result.code}).`);
}

function assertManaged(units: string[], marker: string): void {
  for (const unit of units) {
    const file = path.join(unitFolder(), unit);
    if (fs.existsSync(file) && !isManaged(file, marker)) throw new Failure(`Existing unmanaged unit preserved: ${file}`);
  }
}

async function installTimer(output: Output, name: string, marker: string, service: string, timer: string): Promise<void> {
  assertManaged([`${name}.service`, `${name}.timer`], marker);
  fs.mkdirSync(unitFolder(), { recursive: true });
  fs.writeFileSync(path.join(unitFolder(), `${name}.service`), service);
  fs.writeFileSync(path.join(unitFolder(), `${name}.timer`), timer);
  await systemctl(output, 'daemon-reload');
  await systemctl(output, 'enable', '--now', `${name}.timer`);
}

function removeUnits(name: string, marker: string): void {
  for (const unit of [`${name}.service`, `${name}.timer`]) {
    const file = path.join(unitFolder(), unit);
    if (isManaged(file, marker)) fs.unlinkSync(file);
  }
}

const syncService = (exec: string): string => `${SYNC_MARKER}
[Unit]
Description=Synchronize personal agent skills
[Service]
Type=oneshot
ExecStart=${exec}
TimeoutStartSec=5min
`;

const SYNC_TIMER = `${SYNC_MARKER}
[Unit]
Description=Synchronize personal agent skills every hour
[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=2min
[Install]
WantedBy=timers.target
`;

const UPDATE_TIMER = `${UPDATE_MARKER}
[Unit]
Description=Update the Skillarium engine hourly
[Timer]
OnCalendar=hourly
Persistent=true
RandomizedDelaySec=15min
[Install]
WantedBy=timers.target
`;

// --- The two schedules ------------------------------------------------------------------

/** library: passed on when it is not a connected one; the connected ones come from the configuration. */
function syncAction(engine: string, library: string): Action {
  return hiddenAction(path.join(engine, 'scripts', 'sync-hidden.vbs'), engine, library);
}

function syncCommand(engine: string, library: string): string {
  return `/usr/bin/bash ${unitQuote(path.join(engine, 'install.sh'))}${library && ` --library ${unitQuote(library)}`} --sync-only`;
}

export async function installSync(output: Output, engine: string, library: string): Promise<void> {
  if (windows) {
    const name = await syncTask();
    await createTask(name, 'Synchronize personal agent skills hourly while logged in.', syncAction(engine, library), 60, 5);
    output.out(`Installed: ${name}`);
    return;
  }
  await installTimer(output, 'agent-skills', SYNC_MARKER, syncService(syncCommand(engine, library)), SYNC_TIMER);
  output.out('Installed. Inspect: systemctl --user status agent-skills.timer');
}

/** Moves an existing schedule to this engine without changing its times; a missing one stays missing. */
export async function repairSync(output: Output, engine: string): Promise<void> {
  if (windows) {
    await moveTask(await syncTask(), syncAction(engine, ''));
    return;
  }
  const service = path.join(unitFolder(), 'agent-skills.service');
  const text = syncService(syncCommand(engine, ''));
  if (!isManaged(service, SYNC_MARKER) || fs.readFileSync(service, 'utf8') === text) return;
  fs.writeFileSync(service, text);
  await systemctl(output, 'daemon-reload');
  output.out(`Hourly sync now runs ${engine}`);
}

export async function uninstallSync(output: Output): Promise<void> {
  if (windows) {
    const name = await syncTask();
    if (await schtasks('/Query', '/TN', name) === 0 && await schtasks('/Delete', '/TN', name, '/F') !== 0) {
      throw new Failure(`Task Scheduler did not remove the task ${name}.`);
    }
  } else {
    await systemctl(output, 'disable', '--now', 'agent-skills.timer');
    removeUnits('agent-skills', SYNC_MARKER);
    await systemctl(output, 'daemon-reload');
  }
  output.out('Hourly synchronization removed. Skills and links were kept.');
}

/** Hourly self-update for machines without the app (the app updates itself and its engine). */
export async function installUpdates(output: Output, home: string): Promise<void> {
  if (windows) {
    const name = await updateTask();
    await createTask(name, 'Update the Skillarium engine hourly.', updateAction(home), 30, 15);
    output.out(`Hourly Skillarium self-update enabled: ${name}`);
    return;
  }
  await installTimer(output, 'skillarium-update', UPDATE_MARKER, `${UPDATE_MARKER}
[Unit]
Description=Update the Skillarium engine
[Service]
Type=oneshot
Environment=${unitQuote(`SKILLARIUM_HOME=${home}`)}
ExecStart=/usr/bin/bash ${unitQuote(path.join(home, 'current', 'scripts', 'skillarium.sh'))} self-update
TimeoutStartSec=10min
`, UPDATE_TIMER);
  output.out('Hourly Skillarium self-update enabled: systemctl --user status skillarium-update.timer');
}

export async function uninstallUpdates(output: Output): Promise<void> {
  if (windows) {
    const name = await updateTask();
    if (await schtasks('/Query', '/TN', name) === 0) await schtasks('/Delete', '/TN', name, '/F');
  } else {
    await systemctl(silent, 'disable', '--now', 'skillarium-update.timer').catch(() => {});
    removeUnits('skillarium-update', UPDATE_MARKER);
    await systemctl(silent, 'daemon-reload').catch(() => {});
  }
  output.out('Skillarium self-update disabled.');
}

/**
 * After a self-update or rollback the task follows the installed engine: a task of an old
 * engine moves to the hidden launcher, and back when a rollback installs an engine without it.
 */
export async function repairUpdates(output: Output, home: string): Promise<void> {
  if (!windows) return;
  const name = await updateTask();
  const action = updateAction(home);
  if (!await moveTask(name, action)) return;
  output.out(action.command.endsWith('wscript.exe') ? `Self-update task now runs hidden: ${name}`
    : `Self-update task runs PowerShell directly for this engine: ${name}`);
}
