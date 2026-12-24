// A temporary library with two skills, two projects and a profile of its own.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appDir } from './window.mjs';

export const repo = path.resolve(appDir, '..');
export const windows = process.platform === 'win32';
/** The client of this system in an engine folder. */
export const client = path.join('client', 'dist', windows ? 'skillarium.exe' : `skillarium-${os.machine()}`);
export const SHARED = 'shared-skill';
export const OTHER = 'other-skill';

function run(file, args, env, cwd) {
  return execFileSync(file, args, { env, cwd, encoding: 'utf8', windowsHide: true }).trim();
}

export function git(cwd, env, ...args) {
  return run('git', ['-C', cwd, ...args], env);
}

export function makeFixture() {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'agent skills app ')));
  const home = path.join(root, 'user home');
  fs.mkdirSync(home);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    // Sync and Install modes change a scheduled task of this name: never the user's own.
    SKILLARIUM_TASK_NAME: `Skillarium-Test-${path.basename(root).replace(/\W/g, '')}`,
    SKILLARIUM_UPDATE_TASK: `Skillarium-Test-${path.basename(root).replace(/\W/g, '')}-Update`,
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  // The folders every Windows profile has.
  if (windows) for (const folder of [env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(folder, { recursive: true });
  const remote = path.join(root, 'library.git');
  git(root, env, 'init', '--bare', '--initial-branch=main', remote);
  const seed = path.join(root, 'seed');
  fs.mkdirSync(seed);
  git(seed, env, 'init', '-b', 'main');
  for (const relative of ['agent-skills.json', '.gitattributes']) {
    fs.copyFileSync(path.join(repo, 'templates', 'library', relative), path.join(seed, relative));
  }
  const registry = { version: 2, skills: {} };
  for (const name of [SHARED, OTHER]) {
    fs.mkdirSync(path.join(seed, 'skills', name), { recursive: true });
    fs.writeFileSync(path.join(seed, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: Test\n---\nBody\n`);
    registry.skills[name] = { source: { kind: 'local' } };
  }
  fs.writeFileSync(path.join(seed, 'sources.json'), `${JSON.stringify(registry, null, 2)}\n`);
  git(seed, env, 'add', '-A');
  git(seed, env, 'commit', '-m', 'Library');
  git(seed, env, 'remote', 'add', 'origin', remote);
  git(seed, env, 'push', '-u', 'origin', 'main');
  const library = path.join(root, 'library with spaces');
  git(root, env, 'clone', remote, library);
  // The first background run installs the default global links.
  run(path.join(repo, client), ['legacy-install', '--library', library, '--link-only'], env, library);
  const project = (name) => {
    const folder = path.join(root, name);
    fs.mkdirSync(folder);
    git(folder, env, 'init', '-b', 'main');
    fs.writeFileSync(path.join(folder, 'README.md'), 'project\n');
    git(folder, env, 'add', '-A');
    git(folder, env, 'commit', '-m', 'Initial project');
    return folder;
  };
  return { root, home, env, seed, library, alpha: project('project alpha'), beta: project('project beta') };
}

export function linksTo(link, target) {
  try {
    return fs.lstatSync(link).isSymbolicLink() && fs.realpathSync.native(link) === fs.realpathSync.native(target);
  } catch {
    return false;
  }
}
