// One library clone: its format, registry and the technical checks of its skills.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitAnswer, gitCode, gitPaths } from './git.ts';
import { Failure, compareText, isFile, isObject, randomId, readText, windows, type Output } from './system.ts';

/**
 * Highest library format (agent-skills.json "format", absent = 1) this engine
 * understands. A newer library is used read-only until Skillarium is updated.
 * Raise it only together with SUPPORTED_FORMAT in server/hosting.py.
 */
export const SUPPORTED_FORMAT = 1;
export const MAIN = 'main';
export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

export interface SkillEntry {
  source: { kind: string; url?: string; path?: string; ref?: string };
  auto_update?: boolean;
  content_sha256?: string;
  customization?: { content_sha256?: string };
  [key: string]: unknown;
}

export interface Registry {
  version: number;
  skills: Record<string, SkillEntry>;
}

// --- Format ----------------------------------------------------------------------

export function formatOf(text: string): number {
  const config: unknown = JSON.parse(text);
  const format = isObject(config) ? config.format : undefined;
  if (format === undefined || format === null) return 1;
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1) {
    throw new Failure(`Invalid library format: ${JSON.stringify(format)}`);
  }
  return format;
}

/** Format of the working tree, or of a revision; a missing revision (no origin yet) is format 1. */
export async function libraryFormat(repo: string, revision = ''): Promise<number> {
  if (!revision) return formatOf(readText(path.join(repo, 'agent-skills.json')));
  const text = await gitAnswer(repo, ['show', `${revision}:agent-skills.json`]);
  return text === null ? 1 : formatOf(text);
}

export async function assertFormat(repo: string, revision = ''): Promise<void> {
  const format = await libraryFormat(repo, revision);
  if (format > SUPPORTED_FORMAT) {
    throw new Failure(`READ-ONLY: library format ${format} needs a newer Skillarium (this one supports ${SUPPORTED_FORMAT}); `
      + 'skills keep working, edits stay local until you update.');
  }
}

/**
 * Merges, commits and publications need the working tree, the shared branch and any given
 * revision (a proposal) in a format this engine understands.
 */
export async function assertWritable(repo: string, ...revisions: string[]): Promise<void> {
  await assertFormat(repo);
  if (await gitCode(repo, ['rev-parse', '--verify', '-q', '@{upstream}']) === 0) await assertFormat(repo, '@{upstream}');
  for (const revision of revisions) await assertFormat(repo, revision);
}

export interface FormatStatus {
  library: number;
  supported: number;
  readOnly: boolean;
}

export async function formatStatus(repo: string): Promise<FormatStatus> {
  const format = Math.max(await libraryFormat(repo), await libraryFormat(repo, `refs/remotes/origin/${MAIN}`));
  return { library: format, supported: SUPPORTED_FORMAT, readOnly: format > SUPPORTED_FORMAT };
}

// --- Registry and skill folders ----------------------------------------------------

export function parseRegistry(text: string): Registry {
  let registry: unknown;
  try { registry = JSON.parse(text); } catch { registry = null; }
  if (!isObject(registry) || registry.version !== 2 || !isObject(registry.skills)) throw new Failure('Invalid skill registry.');
  return registry as unknown as Registry;
}

export function readRegistry(repo: string): Registry {
  return parseRegistry(readText(path.join(repo, 'sources.json')));
}

export const skillFolder = (repo: string, name: string): string => path.join(repo, 'skills', name);

/** Registered skills plus folders published by clients before server registration. */
export function libraryNames(repo: string): string[] {
  const names = new Set(Object.keys(readRegistry(repo).skills));
  const root = path.join(repo, 'skills');
  if (fs.existsSync(root)) {
    for (const name of fs.readdirSync(root)) {
      // A folder without SKILL.md is what ignored files leave of a skill the library dropped.
      if (SKILL_NAME.test(name) && isFile(path.join(root, name, 'SKILL.md'))) names.add(name);
    }
  }
  return [...names].sort(compareText);
}

const DEVICES = /^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[1-9\u00b9\u00b2\u00b3])$/i;
const GIT_FILES = new Set(['.git', '.gitattributes']);

/** Names every connected machine can create: Windows device names, characters, case aliases. */
export function checkWindowsPaths(paths: Iterable<string>): void {
  const seen = new Map<string, string>();
  for (const item of paths) {
    let prefix = '';
    for (const part of item.split('/')) {
      const stem = (part.split('.')[0] ?? '').replace(/ +$/, '');
      if (!part || part === '..' || /[<>:"\\|?*\x00-\x1f]/.test(part) || /[ .]$/.test(part)
        || part.length > 255 || GIT_FILES.has(part.toLowerCase()) || DEVICES.test(stem)) {
        throw new Failure(`Windows-incompatible skill path: ${item}`);
      }
      prefix += (prefix ? '/' : '') + part;
      // Windows compares letter by letter: a sharp s does not become two letters.
      const key = [...prefix].map((letter) => (letter.toUpperCase().length === letter.length ? letter.toUpperCase() : letter)).join('');
      const known = seen.get(key);
      if (known !== undefined && known !== prefix) throw new Failure(`Windows path collision: ${known} / ${prefix}`);
      seen.set(key, prefix);
    }
  }
}

/** Structure of the frontmatter only; the meaning of the instructions is not reviewed. */
export function checkSkillText(name: string, text: string): void {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const end = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  if (end < 0) throw new Failure(`Invalid skill ${name}: SKILL.md needs frontmatter`);
  const header = lines.slice(1, end);
  const found = header.map((line) => /^name:\s*(.+)$/.exec(line)?.[1]).find((value) => value !== undefined);
  if (found === undefined || found.trim().replace(/^["']+|["']+$/g, '') !== name) {
    throw new Failure(`Invalid skill ${name}: SKILL.md name must match the folder`);
  }
  if (!header.some((line) => /^description:\s*\S/.test(line))) throw new Failure(`Invalid skill ${name}: SKILL.md needs a description`);
}

/** Everything in a folder, links not followed. */
export function* walk(folder: string, prefix = ''): Generator<{ relative: string; full: string; entry: fs.Dirent }> {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    const full = path.join(folder, entry.name);
    yield { relative, full, entry };
    if (entry.isDirectory()) yield* walk(full, `${relative}/`);
  }
}

const isLink = (item: string): boolean => fs.lstatSync(item, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/** A skill folder that may be linked and published. */
export async function checkSkill(output: Output, repo: string, name: string): Promise<void> {
  if (!SKILL_NAME.test(name) || name.length > 64) throw new Failure(`Invalid skill name: ${name}`);
  const folder = skillFolder(repo, name);
  const main = path.join(folder, 'SKILL.md');
  if (!isFile(main)) {
    throw new Failure(`Missing skill folder or SKILL.md: ${name}; deleting a whole skill needs an explicit management change.`);
  }
  if ([path.join(repo, 'skills'), folder, main].some(isLink)) throw new Failure('Unsafe catalog skill path.');
  for (const { entry } of walk(folder)) {
    if (entry.isSymbolicLink() || GIT_FILES.has(entry.name.toLowerCase())) {
      throw new Failure('Unsupported link or Git metadata in a skill; preserved.');
    }
  }
  checkSkillText(name, fs.readFileSync(main, 'utf8'));
  const files = await gitPaths(output, repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `skills/${name}`]);
  checkWindowsPaths([`skills/${name}`, ...files.filter((file) => fs.lstatSync(path.join(repo, file), { throwIfNoEntry: false }))]);
}

/**
 * Hash of a folder's names and bytes, as the server computes it: files in the order of
 * their path components.
 */
export function treeHash(folder: string): string {
  const digest = crypto.createHash('sha256');
  const add = (directory: string, prefix: string): void => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) add(full, `${prefix}${entry.name}/`);
      else if (entry.isFile()) {
        digest.update(`${prefix}${entry.name}\0`);
        digest.update(crypto.createHash('sha256').update(fs.readFileSync(full)).digest());
        digest.update('\0');
      } else throw new Failure('Symlinks in skill content are unsupported.');
    }
  };
  add(folder, '');
  return digest.digest('hex');
}

// --- Identity and Git folders --------------------------------------------------------

/** The service name of this installation; it is part of branch names and of the commit author. */
export async function machineName(repo: string): Promise<string> {
  const name = await gitAnswer(repo, ['config', '--get', 'agent-skills.machine'])
    || (windows && process.env.COMPUTERNAME) || os.hostname().split('.')[0] || '';
  if (!MACHINE_NAME.test(name)) throw new Failure('Invalid machine name; set: git config agent-skills.machine <name>');
  return name;
}

export async function cloneId(output: Output, repo: string): Promise<string> {
  const known = await gitAnswer(repo, ['config', '--get', 'agent-skills.clone-id']);
  if (known) return known;
  const id = randomId(4);
  await git(output, repo, ['config', 'agent-skills.clone-id', id]);
  return id;
}

/** Service identity of one command; the user's own Git settings stay untouched. */
export async function serviceIdentity(repo: string): Promise<Record<string, string>> {
  const machine = await machineName(repo);
  const name = `agent-skills/${machine}`;
  const email = `agent-skills+${machine}@localhost`;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
}

export async function gitFolder(output: Output, repo: string): Promise<string> {
  return path.resolve(await git(output, repo, ['rev-parse', '--absolute-git-dir']));
}

/** A path inside the Git folder as Git places it (a worktree shares some of them). */
export async function gitPath(output: Output, repo: string, name: string): Promise<string> {
  return path.resolve(repo, await git(output, repo, ['rev-parse', '--git-path', name]));
}

/** Runs a step in a disposable worktree inside the Git folder, so nothing half-done is ever installed. */
export async function inWorktree<T>(
  output: Output, repo: string, label: string, revision: string, step: (worktree: string, hooks: string) => Promise<T>,
): Promise<T> {
  const worktree = path.join(await gitFolder(output, repo), `${label}-${randomId(8)}`);
  await git(output, repo, ['worktree', 'add', '-q', '--detach', worktree, revision]);
  try {
    // An empty folder of hooks: those of the user are not meant for these commits.
    const hooks = path.join(worktree, '.empty-hooks');
    fs.mkdirSync(hooks);
    return await step(worktree, `core.hooksPath=${hooks}`);
  } finally {
    await git(output, repo, ['worktree', 'remove', '--force', worktree]);
  }
}
