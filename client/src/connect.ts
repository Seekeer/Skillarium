// Connects this machine to a library: `skillarium client` and the app's first-run screen.
// Repeating it with the URL of a connected library only repairs that connection.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindingsLock } from './bindings.ts';
import { configuredLibraries, isLibrary, originOf, preferredLibraries, writeConfig, type ConfiguredLibrary } from './config.ts';
import { downloadRelease, engineHome, type ReleaseFile } from './engine.ts';
import { git, gitAnswer, tryGit } from './git.ts';
import { forgetCredentials, storedCredential } from './hosting.ts';
import { NetworkFailure, request } from './http.ts';
import { runInstaller } from './installer.ts';
import { installUpdates } from './schedule.ts';
import { readSecret } from './terminal.ts';
import {
  Failure, canonicalPath, homeDir, isFile, isFolder, isObject, messageOf, randomId, readText, run, samePath, silent, system32, windows,
  type Output,
} from './system.ts';

export interface ConnectOptions {
  /** Address of the library: https://host/owner/name.git. */
  library: string;
  path?: string;
  /** Short local name of the library; by default the repository name. */
  name?: string;
  token?: string;
  tokenFile?: string;
  machine?: string;
  noApp?: boolean;
  noSchedule?: boolean;
  noLaunch?: boolean;
  /** Run by the app: it is installed already and keeps the engine updated. */
  fromApp?: boolean;
}

interface Address {
  scheme: string;
  host: string;
  base: string;
  owner: string;
  name: string;
  url: string;
  /** Host, hosting prefix, owner and name: the same repository on another host differs. */
  key: string;
}

export function parseAddress(url: string): Address | null {
  const match = /^(https?):\/\/([^/@]+)((?:\/[^/]+)*)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!match) return null;
  const [, scheme = '', host = '', prefix = '', owner = '', name = ''] = match;
  const base = `${scheme}://${host}${prefix}`;
  return { scheme, host, base, owner, name, url: `${base}/${owner}/${name}.git`, key: `${base}/${owner}/${name}`.toLowerCase() };
}

async function readToken(options: ConnectOptions, output: Output): Promise<string> {
  let token = options.token ?? '';
  if (options.tokenFile) token = readText(options.tokenFile);
  else if (!token) {
    output.out('Gitea access token for the library (read:user, write:repository); it goes to the Git credential helper.');
    token = await readSecret('Token: ');
  }
  token = token.trim();
  if (!token) throw new Failure('No token given.');
  return token;
}

async function askGitea(target: Address, token: string, resource: string): Promise<Record<string, unknown>> {
  const api = `${target.base}/api/v1`;
  const response = await request({ url: api + resource, headers: { Authorization: `token ${token}`, Accept: 'application/json' } })
    .catch((error: unknown) => {
      throw error instanceof NetworkFailure ? new Failure(`Unable to connect to Gitea at ${api}: ${error.message}`) : error;
    });
  if (response.status !== 200) throw new Failure(`Gitea ${resource} answered ${response.status}.`);
  let data: unknown;
  try { data = JSON.parse(response.body.toString('utf8')); } catch { data = null; }
  if (!isObject(data)) throw new Failure(`Gitea ${resource} answered with something else than JSON.`);
  return data;
}

async function saveCredential(output: Output, target: Address, login: string, token: string): Promise<void> {
  if (!await gitAnswer(null, ['config', '--get', 'credential.helper'])) {
    const manager = windows && await gitAnswer(null, ['credential-manager', '--version']) !== null;
    const helper = manager ? 'manager' : 'store';
    await git(output, null, ['config', '--global', 'credential.helper', helper]);
    output.out(`Git credential helper: ${helper}${manager ? '' : ' (~/.git-credentials, readable by this user only)'}`);
  }
  const input = `protocol=${target.scheme}\nhost=${target.host}\nusername=${login}\npassword=${token}\n\n`;
  if ((await tryGit(null, ['credential', 'approve'], { input })).code !== 0) {
    throw new Failure('The Git credential helper did not store the token.');
  }
  forgetCredentials();
}

async function findKnown(libraries: ConfiguredLibrary[], key: string): Promise<ConfiguredLibrary | null> {
  for (const item of libraries) {
    let address = parseAddress(item.url);
    if (!address && fs.existsSync(path.join(item.path, '.git'))) address = parseAddress(await originOf(item.path));
    if (address?.key === key) return item;
  }
  return null;
}

// An elevated run leaves the folders it creates to the Administrators group, and Git then
// refuses the clone to the hourly sync, which is not elevated ("dubious ownership"). Node
// has no call for owners, so this rare repair is a few lines of PowerShell.
// Only .NET calls: started from PowerShell 7, Windows PowerShell inherits a module path
// without its own commands.
const GIVE_TO_USER = `$ErrorActionPreference = 'Stop'
$administrators = New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'
$folder = New-Object IO.DirectoryInfo $env:SKILLARIUM_FOLDER
if ($folder.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier]) -ne $administrators) { exit 3 }
# Only the owner is written; the access rules stay as they are.
$security = New-Object Security.AccessControl.DirectorySecurity
$security.SetOwner([Security.Principal.WindowsIdentity]::GetCurrent().User)
$folder.SetAccessControl($security)`;

async function giveCloneToUser(output: Output, clone: string): Promise<void> {
  if (!windows) return;
  const probe = await tryGit(clone, ['rev-parse', '--git-dir']);
  const refused = probe.code !== 0 && probe.stderr.includes('S-1-5-32-544');
  // High integrity: only an elevated process has it.
  const groups = await run(system32('whoami.exe'), ['/groups', '/fo', 'csv', '/nh']);
  if (!refused && !/S-1-16-(12288|16384)/.test(groups.stdout.toString('latin1'))) return;
  for (const folder of [clone, path.join(clone, '.git')]) {
    if (!isFolder(folder)) continue;
    const { code } = await run(system32('WindowsPowerShell\\v1.0\\powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(GIVE_TO_USER, 'utf16le').toString('base64')],
      { env: { ...process.env, SKILLARIUM_FOLDER: folder } });
    if (code === 3) continue;
    if (code !== 0) {
      throw new Failure(`${folder} belongs to Administrators, so Git refuses it to the hourly sync, and its owner cannot be changed. `
        + 'Repeat this command as administrator.');
    }
    output.out(`Owner of ${folder} set to the current user.`);
  }
}

/** Installs the app of the engine's release; returns its program, or null when there is none. */
async function installApp(output: Output, engine: string): Promise<string | null> {
  const release = path.join(engine, 'release.json');
  const feed: unknown = isFile(release) ? JSON.parse(readText(release)) : null;
  const app = isObject(feed) && isObject(feed.app) ? feed.app[windows ? 'windows' : 'linux'] as ReleaseFile | undefined : undefined;
  if (!app) {
    output.err(`WARNING: This Skillarium release has no ${windows ? 'Windows' : 'Linux'} app; skills and sync work without it.`);
    return null;
  }
  const data = await downloadRelease(app);
  if (windows) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium-app-'));
    try {
      const installer = path.join(folder, path.basename(app.file));
      fs.writeFileSync(installer, data);
      // NSIS per-user installation into %LOCALAPPDATA%\Programs\Skillarium.
      const { code } = await run(installer, ['/S']);
      if (code !== 0) throw new Failure(`The app installer failed (exit ${code}).`);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
    output.out('Skillarium app installed.');
    return path.join(process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local'), 'Programs', 'Skillarium', 'Skillarium.exe');
  }
  const program = path.join(homeDir(), '.local', 'bin', 'Skillarium.AppImage');
  const menu = path.join(homeDir(), '.local', 'share', 'applications');
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.mkdirSync(menu, { recursive: true });
  const incoming = `${program}.${randomId(4)}.new`;
  fs.writeFileSync(incoming, data, { mode: 0o755 });
  fs.renameSync(incoming, program);
  fs.writeFileSync(path.join(menu, 'skillarium.desktop'), `[Desktop Entry]
Type=Application
Name=Skillarium
Comment=Shared agent skills and project connections
Exec="${program}" %U
Terminal=false
Categories=Development;
`);
  output.out(`Skillarium app installed: ${program}`);
  return program;
}

/** engine: the folder schedules and links go through (…/current of an installed engine). */
export async function connect(output: Output, engine: string, options: ConnectOptions): Promise<void> {
  const target = parseAddress(options.library.trim());
  if (!target) throw new Failure('Expected the library as https://host/owner/name.git (no credentials in the URL).');
  // A library connected before keeps its folder and name: repeating only repairs it.
  const libraries = await configuredLibraries();
  const known = await findKnown(libraries, target.key);
  const isTaken = (value: string): boolean => !known && libraries.some((item) => item.name === value);
  let name = options.name || known?.name || target.name;
  if (isTaken(name)) name = `${target.owner}-${target.name}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) throw new Failure(`Invalid library name: ${name}; pass --name.`);
  if (isTaken(name)) throw new Failure(`A library named ${name} is connected already; pass --name.`);
  const folder = path.resolve(options.path || known?.path
    || path.join(homeDir(), 'Skillarium', libraries.length && !known ? name : 'library'));

  const token = await readToken(options, output);
  const user = await askGitea(target, token, '/user');
  const login = String(user.login);
  const repository = await askGitea(target, token, `/repos/${target.owner}/${target.name}`);
  if (!isObject(repository.permissions) || !repository.permissions.push) {
    throw new Failure(`The token of ${login} cannot write to ${target.owner}/${target.name}.`);
  }
  const stored = await storedCredential(null, target.scheme, target.host, { GIT_ASKPASS: 'true', SSH_ASKPASS: 'true' });
  if (stored?.username && stored.username !== login) {
    output.err(`WARNING: Git keeps one token per host: the stored token of another account on ${target.host} is replaced; `
      + 'libraries of that account stop syncing.');
  }
  await saveCredential(output, target, login, token);

  if (fs.existsSync(path.join(folder, '.git'))) {
    const origin = await originOf(folder);
    if (parseAddress(origin)?.key !== target.key) throw new Failure(`${folder} is a clone of ${origin}, not of ${target.url}; pass --path.`);
    output.out(`Existing clone kept: ${folder}`);
  } else if (fs.existsSync(folder) && !(isFolder(folder) && !fs.readdirSync(folder).length)) {
    throw new Failure(`${folder} exists and is not a clone; pass --path.`);
  } else {
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    await git(output, null, ['-c', 'credential.interactive=false', 'clone', '-q', target.url, folder]);
    output.out(`Library cloned into ${folder}`);
  }
  await giveCloneToUser(output, folder);
  if (!isLibrary(folder)) throw new Failure(`${target.url} is not a skill library.`);
  if (options.machine) await git(output, folder, ['config', 'agent-skills.machine', options.machine]);

  // Applied to the configuration as it is now, not as it was before the clone, under the
  // lock of the links, so a parallel connection or disconnection is never lost.
  const clone = windows ? folder : canonicalPath(folder);
  let count = 0;
  const lock = await bindingsLock(engine);
  try {
    let list = await configuredLibraries();
    const current = await findKnown(list, target.key);
    if (current) {
      name = current.name;
      list = list.map((item) => (item === current ? { name, path: clone, url: target.url } : item));
    } else {
      if (list.some((item) => item.name === name)) throw new Failure(`A library named ${name} is connected already; pass --name.`);
      // A configured entry of the same folder gives way to this one.
      list = list.filter((item) => !(isFolder(item.path) && samePath(canonicalPath(item.path), canonicalPath(clone))));
      list.push({ name, path: clone, url: target.url });
    }
    writeConfig(list, preferredLibraries());
    count = list.length;
  } finally { lock.release(); }

  const program = options.noApp || options.fromApp ? null : await installApp(output, engine);
  const code = await runInstaller(output, engine, options.noSchedule ? 'sync' : 'install', clone);
  if (code !== 0) throw new Failure('Linking the skills failed; see the messages above.');
  // Without the app nothing else updates the engine.
  if (!program && !options.fromApp && !options.noSchedule) await installUpdates(output, engineHome());
  if (program && !options.noLaunch && isFile(program) && (windows || process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    try { spawn(program, [], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch (error) { silent.err(messageOf(error)); }
  }
  output.out(`CONNECTED: ${target.url} in ${clone} as ${name} (${count} libraries connected)`);
}
