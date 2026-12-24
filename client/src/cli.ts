// The skillarium command. Schedules, the server and the app of 0.2.x call it through files
// they know (install.*, projects.*, scripts/setup-client.*), with the options of the native
// clients: -Mode Sync and --sync-only mean the same here.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { add, ADD_USAGE } from './add.ts';
import { resolveLibrary } from './config.ts';
import { connect } from './connect.ts';
import { engineHome, install, installedEngine, rollback, selfUpdate, showEngineStatus } from './engine.ts';
import { libraryLock, runInstaller, type InstallerMode } from './installer.ts';
import { parseOptions, splitLibrary } from './options.ts';
import { runProjects } from './projects.ts';
import { STRATEGIES, approveUpdate, listUpdates, resolveUpdate, reviewUpdate, showLibraryStatus } from './proposals.ts';
import { installUpdates, uninstallSync, uninstallUpdates } from './schedule.ts';
import { setUpdatePolicy } from './sync.ts';
import { Failure, messageOf, windows, type Output } from './system.ts';

const USAGE = `Usage: skillarium <command>
  status                         engine version, channel, library format and mode
  sync                           fetch and publish the connected libraries now
  self-update [--channel C]      install the newest release of the channel (stable|beta)
  rollback                       return to the previous version and skip the current one
  install [--version V] [--channel C]
                                 install a release (first installation or a fixed version)
  enable-updates | disable-updates
                                 hourly self-update (machines without the app)
${windows ? '' : `  server ...                     set up the library server (see: skillarium server --help)
`}  client ...                     connect a library; another URL adds one more (see: skillarium client --help)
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
                                 a skill folder or its SKILL.md (see: skillarium add --help)
  projects ...                   skills of single projects (see: skillarium projects)`;

const CLIENT_USAGE = `Usage: skillarium client --library <url> [--path <folder>] [--name <name>] [--token-file <file>]
                         [--machine <name>] [--no-app] [--no-schedule] [--no-launch]
Connects this machine to a skill library: https://host/owner/name.git. Asks for the Gitea
token unless --token-file gives it. Another URL adds one more library; repeating a connected
one repairs its connection.`;

// --- Commands of one library -----------------------------------------------------------------

/** Arguments of the commands that work with the updates of external skills. */
const UPDATE_COMMANDS: Record<string, string[]> = {
  updates: [],
  review: ['skill'],
  approve: ['skill', 'commit'],
  resolve: ['skill', 'commit', 'strategy'],
  policy: ['skill', 'auto|confirm'],
  'library-status': [],
};

async function runUpdates(output: Output, engine: string, command: string, args: string[]): Promise<number> {
  const { library, rest } = splitLibrary(args);
  const names = UPDATE_COMMANDS[command]!;
  if (rest.length !== names.length) {
    throw new Failure(`Usage: skillarium ${[command, ...names.map((name) => `<${name}>`)].join(' ')}`, 2);
  }
  const [skill = '', commit = '', strategy = ''] = rest;
  if (command === 'resolve' && !STRATEGIES.includes(strategy)) throw new Failure('The strategy is keep-ours, take-upstream or merged.', 2);
  const repo = await resolveLibrary(library);
  const lock = await libraryLock(output, repo, engine);
  if (!lock) {
    output.out('Another sync is running; skipped.');
    return 0;
  }
  try {
    switch (command) {
      case 'updates': await listUpdates(output, repo); break;
      case 'review': await reviewUpdate(output, repo, skill); break;
      case 'approve': await approveUpdate(output, repo, skill, commit); break;
      case 'resolve': await resolveUpdate(output, repo, skill, commit, strategy); break;
      case 'policy': await setUpdatePolicy(output, repo, skill, commit); break;
      default: await showLibraryStatus(output, repo);
    }
    return 0;
  } finally { lock.release(); }
}

/** install.sh and install.ps1: --sync-only or -Mode Sync, --review <skill> or -Mode Review -Skill <skill>. */
async function runLegacyInstaller(output: Output, engine: string, args: string[]): Promise<number> {
  const { library, rest } = splitLibrary(args);
  let mode = 'install';
  let positional: string[];
  if (rest.some((item) => /^-(Mode|Skill|Commit|Strategy|Policy)$/i.test(item))) {
    const { values } = parseOptions(rest, ['mode', 'skill', 'commit', 'strategy', 'policy']);
    mode = (values.get('mode') ?? mode).toLowerCase();
    positional = ['skill', 'commit', 'strategy', 'policy'].map((name) => values.get(name)).filter((value) => value !== undefined);
  } else {
    const [first, ...others] = rest;
    if (first !== undefined) mode = first.replace(/^--/, '').replace(/-only$/, '');
    positional = others;
  }
  const given = library ? ['--library', library] : [];
  if (mode in UPDATE_COMMANDS && mode !== 'library-status') return runUpdates(output, engine, mode, [...given, ...positional]);
  if (positional.length) throw new Failure(`Unexpected arguments: ${positional.join(' ')}`, 2);
  if (mode === 'status') return runUpdates(output, engine, 'library-status', given);
  if (mode === 'uninstall') {
    await uninstallSync(output);
    return 0;
  }
  if (!['install', 'sync', 'link'].includes(mode)) throw new Failure(`Unknown mode: ${mode}`, 2);
  return runInstaller(output, engine, mode as InstallerMode, library);
}

/** engine: found, or installed, only once the arguments make sense. */
async function runClient(output: Output, engine: () => Promise<string>, args: string[]): Promise<number> {
  const { values, positional } = parseOptions(args, ['library', 'path', 'name', 'tokenfile', 'machine'],
    ['noapp', 'noschedule', 'notimers', 'nolaunch', 'fromapp', 'help', 'h']);
  if (values.has('help') || values.has('h')) {
    output.out(CLIENT_USAGE);
    return 0;
  }
  const library = values.get('library');
  if (!library || positional.length) {
    output.err(CLIENT_USAGE);
    return 2;
  }
  await connect(output, await engine(), {
    library,
    path: values.get('path'),
    name: values.get('name'),
    tokenFile: values.get('tokenfile'),
    machine: values.get('machine'),
    noApp: values.has('noapp'),
    noSchedule: values.has('noschedule') || values.has('notimers'),
    noLaunch: values.has('nolaunch'),
    fromApp: values.has('fromapp'),
  });
  return 0;
}

function noArguments(args: string[], usage: string): void {
  if (args.length) throw new Failure(`Usage: skillarium ${usage}`, 2);
}

/** The installed engine; roles install it first, the other commands ask for it. */
async function requireEngine(output: Output, engine: string, installMissing: boolean): Promise<string> {
  if (installedEngine() === null) {
    if (!installMissing) throw new Failure('Skillarium is not installed: skillarium install.');
    await install(output, engine);
  }
  return installedEngine()!;
}

/** engine: the folder this client runs from, spelled as it was called (…/current/…). */
export async function runCommand(output: Output, engine: string, args: string[]): Promise<number> {
  const [command = 'help', ...rest] = args;
  switch (command) {
    case 'status': noArguments(rest, 'status'); await showEngineStatus(output); return 0;
    case 'self-update':
    case 'install': {
      const { values, positional } = parseOptions(rest, command === 'install' ? ['version', 'channel'] : ['channel']);
      noArguments(positional, `${command} [--channel stable|beta]`);
      const options = { version: values.get('version'), channel: values.get('channel') };
      await (command === 'install' ? install : selfUpdate)(output, engine, options);
      return 0;
    }
    case 'rollback': noArguments(rest, 'rollback'); await rollback(output, engine); return 0;
    case 'enable-updates': noArguments(rest, 'enable-updates'); await installUpdates(output, engineHome()); return 0;
    case 'disable-updates': noArguments(rest, 'disable-updates'); await uninstallUpdates(output); return 0;
    case 'server': {
      if (windows) break;
      const current = await requireEngine(output, engine, true);
      const result = spawnSync('bash', [path.join(current, 'server', 'setup.sh'), ...rest], { stdio: 'inherit' });
      if (result.error) throw new Failure(`Cannot run bash: ${result.error.message}`);
      return result.status ?? 1;
    }
    case 'client': return runClient(output, () => requireEngine(output, engine, true), rest);
    case 'sync': {
      const { library, rest: others } = splitLibrary(rest);
      noArguments(others, 'sync [--library <name>]');
      return runInstaller(output, await requireEngine(output, engine, false), 'sync', library);
    }
    case 'libraries':
      if (rest.length && (rest[0] !== 'order' || rest.length < 2)) throw new Failure('Usage: skillarium libraries [order <library>...]', 2);
      return runProjects(output, await requireEngine(output, engine, false), '', rest.length ? rest : ['libraries']);
    case 'prefer':
      if (rest.length !== 2) throw new Failure('Usage: skillarium prefer <skill> <library>|auto', 2);
      return runProjects(output, await requireEngine(output, engine, false), '', args);
    case 'disconnect':
      if (rest.length < 1 || rest.length > 2) throw new Failure('Usage: skillarium disconnect <library> [--force]', 2);
      return runProjects(output, await requireEngine(output, engine, false), '', args);
    case 'updates':
    case 'review':
    case 'approve':
    case 'resolve':
    case 'policy': return runUpdates(output, await requireEngine(output, engine, false), command, rest);
    case 'add':
      if (!rest.length || rest.some((item) => /^--?h(elp)?$/i.test(item))) {
        output.out(ADD_USAGE);
        return rest.length ? 0 : 2;
      }
      return add(output, await requireEngine(output, engine, true), rest);
    case 'projects': {
      const { library, rest: others } = splitLibrary(rest);
      return runProjects(output, engine, library, others);
    }
    // The files schedules and older apps call; they work with the engine they belong to.
    case 'legacy-install': return runLegacyInstaller(output, engine, rest);
    case 'legacy-client': return runClient(output, async () => engine, rest);
    case 'help':
    case '--help':
    case '-h':
    case '-Help': output.out(USAGE); return 0;
    default: break;
  }
  output.err(USAGE);
  return 2;
}

/** One plain line for a person and for the app; the stack only for debugging. */
export function reportFailure(output: Output, error: unknown): number {
  output.err(`ERROR: ${messageOf(error)}`);
  if (process.env.SKILLARIUM_DEBUG && error instanceof Error) output.err(error.stack ?? '');
  return error instanceof Failure ? error.code : 1;
}
