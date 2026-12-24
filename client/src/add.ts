// `skillarium add`: a new skill of the library. An own folder is copied into the clone and
// published by the synchronization; a skill of an external source is registered through a
// pull request with identical skills/ and upstream/ trees, which any machine may propose.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTar, unpack, type ArchiveFile } from './archive.ts';
import { resolveLibrary } from './config.ts';
import { git, gitAnswer, gitBytes, gitCode, gitPaths, tryGit } from './git.ts';
import { Hosting } from './hosting.ts';
import { request } from './http.ts';
import { libraryLock, runInstaller } from './installer.ts';
import {
  MAIN, SKILL_NAME, assertFormat, checkWindowsPaths, machineName, parseRegistry, readRegistry, serviceIdentity, skillFolder, treeHash, walk,
  type SkillEntry,
} from './library.ts';
import { parseOptions } from './options.ts';
import { parseLink, type Source } from './source.ts';
import { isAncestor } from './sync.ts';
import { ask } from './terminal.ts';
import { Failure, cacheDir, isFile, isFolder, messageOf, randomId, rename, samePath, sleep, windows, type Output } from './system.ts';

const MAX_SKILL = 32 * 1024 * 1024;
const TOO_LARGE = 'Skill exceeds 32 MiB limit';

export const ADD_USAGE = `Usage: skillarium add <папка|ссылка> [--policy auto|confirm] [--library <имя>] [--name <имя>]
                      [--path <папка>] [--ref <ветка>] [--dry-run] [--no-publish]
Добавляет скилл в библиотеку: своя папка (публикуется синхронизацией клиента) или ссылка на
репозиторий, папку скилла или его SKILL.md (запись в реестре проверяет правило PR).
  --policy      обновления внешнего скилла: auto — применять совместимые, confirm — подтверждать;
                без него команда спросит
  --library     имя подключённой библиотеки; по умолчанию первая в списке
  --name        проверить, что SKILL.md называет скилл так
  --path        папка скилла в репозитории, если ссылка ведёт на сам репозиторий
  --ref         ветка или полный ref вместо основной ветки
  --dry-run     только проверить
  --no-publish  своя папка: только скопировать`;

// --- Checks shared by both ways --------------------------------------------------------------

/** Name in SKILL.md; expected: the name it has to be. */
export function skillNameOf(bytes: Buffer, expected?: string): string {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!/^---\r?\n/.test(text)) throw new Failure('Missing SKILL.md frontmatter');
  const end = text.indexOf('---', 3);
  if (end < 0) throw new Failure('Unterminated frontmatter');
  const header = text.slice(3, end);
  const name = /^name:[^\S\r\n]*([^\r\n]+)/m.exec(header)?.[1]?.trim().replace(/^["']+|["']+$/g, '');
  if (!name) throw new Failure('Missing SKILL.md name');
  if (expected !== undefined && name !== expected) throw new Failure('SKILL.md name must match registry name');
  if (!/^description:\s*\S/m.test(header)) throw new Failure('Missing description');
  return name;
}

function checkName(name: string): void {
  if (!SKILL_NAME.test(name) || name.length > 64) throw new Failure('Invalid skill name');
  checkWindowsPaths([name]);
}

// --- An own folder ------------------------------------------------------------------------------

/** Checks a folder before anything is copied; returns the hash of its content. */
function checkFolder(folder: string, name: string): string {
  const items = [...walk(folder)];
  checkWindowsPaths(items.map((item) => item.relative));
  let total = 0;
  for (const { entry, full } of items) {
    if (!entry.isFile() && !entry.isDirectory()) throw new Failure('Unsupported local skill file or path');
    if (entry.isFile()) total += fs.statSync(full).size;
  }
  if (total > MAX_SKILL) throw new Failure(TOO_LARGE);
  skillNameOf(fs.readFileSync(path.join(folder, 'SKILL.md')), name);
  return treeHash(folder);
}

async function addFolder(output: Output, engine: string, repo: string, given: string, options: AddOptions): Promise<number> {
  const supplied = path.resolve(given);
  if (fs.lstatSync(supplied).isSymbolicLink()) throw new Failure('Local skill must be a regular directory');
  const source = fs.realpathSync.native(supplied);
  const main = path.join(source, 'SKILL.md');
  if (!isFile(main)) throw new Failure('Укажите папку скилла с файлом SKILL.md');
  if (fs.lstatSync(main).isSymbolicLink()) throw new Failure('Unsupported local skill file or path');
  const name = skillNameOf(fs.readFileSync(main), options.name);
  checkName(name);
  const lock = await libraryLock(output, repo, engine);
  if (!lock) throw new Failure('Another client/server operation is running on this copy; skipped');
  const destination = skillFolder(repo, name);
  try {
    if (Object.hasOwn(readRegistry(repo).skills, name)) throw new Failure('Skill already registered; existing installation preserved');
    const hash = checkFolder(source, name);
    const same = isFolder(destination) && samePath(source, fs.realpathSync.native(destination));
    if (!same && fs.lstatSync(destination, { throwIfNoEntry: false })) throw new Failure('Existing skill folder preserved; choose another name');
    if (!same && fs.realpathSync.native(repo).startsWith(source + path.sep)) throw new Failure('Local skill source cannot contain its destination');
    const files = [...walk(source)].filter((item) => item.entry.isFile());
    output.out(`Проверка пройдена: ${name}`);
    output.out(`Источник: ${source}`);
    output.out(`Папка в каталоге: ${destination}`);
    output.out(`Файлов в исходной папке: ${files.length}; байт: ${files.reduce((sum, item) => sum + fs.statSync(item.full).size, 0)}`);
    if (options.dryRun) {
      output.out('Проверка завершена без изменений. Для импорта повторите команду без --dry-run.');
      return 0;
    }
    if (!same) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const temporary = path.join(path.dirname(destination), `.import-${randomId(4)}`);
      try {
        const staged = path.join(temporary, 'content');
        fs.cpSync(source, staged, { recursive: true });
        if (checkFolder(staged, name) !== hash) throw new Failure('Local skill changed during import; retry');
        rename(staged, destination);
      } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
    }
    const listed = new Set((await gitPaths(output, repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', `skills/${name}`]))
      .map((item) => item.slice(`skills/${name}/`.length)));
    output.out(`Скилл ${name} импортирован в ${destination}`);
    output.out(`Файлов для Git: ${listed.size}`);
    for (const item of [...listed].sort()) output.out(`  ${item}`);
    const ignored = [...walk(destination)].filter((item) => item.entry.isFile() && !listed.has(item.relative)).map((item) => item.relative).sort();
    if (ignored.length) output.out(`Пропущено по правилам Git ignore: ${ignored.join(', ')}`);
  } finally { lock.release(); }
  if (!options.publish) {
    output.out('Публикация отключена: файлы останутся локальными до следующей синхронизации клиента.');
    return 0;
  }
  try {
    await runInstaller(output, engine, 'sync', repo);
  } catch (error) {
    output.err(`ERROR: ${messageOf(error)}`);
    output.err(`Публикация не завершена; импорт сохранён в ${destination}`);
    output.err('Синхронизация клиента повторит публикацию через PR.');
    return 1;
  }
  output.out(`Опубликован коммит ${await gitAnswer(repo, ['rev-parse', '--short', 'HEAD'])} через PR; запись в реестре добавит сервер.`);
  output.out('Другие подключённые станции получат скилл при следующей ежечасной синхронизации (сразу — skillarium sync).');
  return 0;
}

// --- An external source ----------------------------------------------------------------------------

interface SkillFile {
  path: string;
  executable: boolean;
  data: Buffer;
}

interface Fetched {
  revision: string;
  files: SkillFile[];
}

type GitSource = Extract<Source, { kind: 'git' }>;

async function sourceGit(folder: string | null, args: string[]): Promise<Buffer> {
  const result = await tryGit(folder, args);
  // Diagnostics of Git may show a URL with credentials.
  if (result.code !== 0) throw new Failure(`Git command failed: ${args.find((item) => /^[a-z]/.test(item) && !item.includes('=')) ?? ''}`);
  return result.stdout;
}

async function latestRevision(source: GitSource): Promise<string> {
  const text = (await sourceGit(null, ['ls-remote', source.url, source.ref, `${source.ref}^{}`])).toString('utf8');
  const refs = new Map(text.split('\n').filter(Boolean).map((line) => {
    const [id = '', name = ''] = line.trim().split(/\s+/);
    return [name, id];
  }));
  const revision = refs.get(`${source.ref}^{}`) ?? refs.get(source.ref);
  if (!revision || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) throw new Failure('Source ref not found');
  return revision;
}

/** Cached bare copy of the source holding this revision. */
async function mirrorOf(source: GitSource, revision: string): Promise<string> {
  const mirror = path.join(cacheDir(), 'repositories', crypto.createHash('sha256').update(source.url).digest('hex'));
  if (!isFile(path.join(mirror, 'HEAD'))) {
    fs.mkdirSync(mirror, { recursive: true });
    await sourceGit(mirror, ['init', '--bare']);
  }
  if (await gitCode(mirror, ['cat-file', '-e', `${revision}^{commit}`]) !== 0) {
    await sourceGit(mirror, ['fetch', '--no-tags', '--depth=1', source.url, revision]);
  }
  return mirror;
}

/** Folders of the source that hold a SKILL.md, relative to the folder of the link. */
async function skillFolders(source: GitSource, mirror: string, revision: string): Promise<string[]> {
  const prefix = source.path === '.' ? '' : `${source.path}/`;
  const names = (await sourceGit(mirror, ['ls-tree', '-r', '-z', '--name-only', revision, '--', prefix || '.'])).toString('utf8').split('\0');
  return names.filter((name) => name.startsWith(prefix) && path.posix.basename(name) === 'SKILL.md')
    .map((name) => path.posix.dirname(name.slice(prefix.length))).sort();
}

/**
 * Files of the source folder as the server extracts them: `git archive` without the line
 * endings of this machine, or the content hashes would differ between Windows and Linux.
 */
async function fetchGit(source: GitSource, mirror: string, revision: string): Promise<SkillFile[]> {
  const tree = source.path === '.' ? revision : `${revision}:${source.path}`;
  const archive = await sourceGit(mirror, ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'archive', '--format=tar', tree]);
  const entries: ArchiveFile[] = [...readTar(archive)];
  checkWindowsPaths(entries.map((entry) => entry.name.replace(/\/$/, '')));
  if (entries.some((entry) => entry.kind === 'other')) throw new Failure('Only regular files and directories may be imported');
  return entries.filter((entry) => entry.kind === 'file').map(({ name, executable, data }) => ({ path: name, executable, data }));
}

async function fetchFile(url: string): Promise<Buffer> {
  const response = await request({ url, limit: MAX_SKILL });
  if (response.status !== 200) throw new Failure(`Download failed (${response.status}): ${url}`);
  if (!response.url.startsWith('https:')) throw new Failure('Download redirected outside HTTPS');
  return response.body;
}

/** The skill behind a link; a folder of several skills is listed back. */
async function fetchSkill(source: Source): Promise<Fetched> {
  if (source.kind === 'url') {
    const data = await fetchFile(source.url);
    return { revision: crypto.createHash('sha256').update(data).digest('hex'), files: [{ path: 'SKILL.md', executable: false, data }] };
  }
  const revision = await latestRevision(source);
  const mirror = await mirrorOf(source, revision);
  const folders = await skillFolders(source, mirror, revision);
  if (!folders.length) throw new Failure('По этой ссылке нет SKILL.md.');
  if (!folders.includes('.')) {
    const more = folders.length > 20 ? ` и ещё ${folders.length - 20}` : '';
    throw new Failure(`По этой ссылке несколько скиллов: ${folders.slice(0, 20).join(', ')}${more}. `
      + 'Дайте ссылку на папку одного из них или добавьте --path <папка>.');
  }
  return { revision, files: await fetchGit(source, mirror, revision) };
}

/** Python sorts paths by their components; the hashes of the registry depend on that order. */
function byComponents(left: SkillFile, right: SkillFile): number {
  const a = left.path.split('/');
  const b = right.path.split('/');
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const order = Buffer.compare(Buffer.from(a[i]!), Buffer.from(b[i]!));
    if (order) return order;
  }
  return a.length - b.length;
}

/** content_sha256 and executable_sha256 exactly as the server computes them. */
export function hashFiles(files: SkillFile[]): { content: string; executable: string } {
  const content = crypto.createHash('sha256');
  const executable = crypto.createHash('sha256');
  for (const file of [...files].sort(byComponents)) {
    content.update(`${file.path}\0`).update(crypto.createHash('sha256').update(file.data).digest()).update('\0');
    executable.update(`${file.path}\0${file.executable ? 'x' : '-'}`);
  }
  return { content: content.digest('hex'), executable: executable.digest('hex') };
}

function checkSource(source: Source): void {
  if (source.kind === 'url') {
    if (!source.url.startsWith('https://')) throw new Failure('Single-file sources require HTTPS');
  } else {
    if (/^(\/|[A-Za-z]:)/.test(source.path) || source.path.includes('\\') || source.path.split('/').includes('..')) {
      throw new Failure('Source path must stay inside its repository');
    }
    if (!/^refs\/(?:heads|tags)\/[^\s~^:?*[\\]+$/.test(source.ref)) throw new Failure('Use a full ref, e.g. refs/heads/main');
  }
  if (/^https?:\/\/[^/]*@/.test(source.url)) throw new Failure('Keep credentials outside source URLs');
}

/** Stores the files and the new registry on top of a tree; nothing in the clone changes. */
async function buildTree(output: Output, repo: string, base: string, name: string, files: SkillFile[], registry: string): Promise<string> {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'skillarium-add-'));
  try {
    const content = path.join(temporary, 'content');
    // Numbered copies: names of a source need not be possible in this file system.
    unpack(files.map((file, index) => ({ name: String(index), kind: 'file', executable: false, data: file.data })), content);
    const store = async (paths: string[]): Promise<string[]> => (paths.length ? (await git(output, repo,
      ['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: `${paths.join('\n')}\n` })).split(/\r?\n/) : []);
    const blobs = await store(files.map((_, index) => path.join(content, String(index)).replaceAll('\\', '/')));
    const registryFile = path.join(temporary, 'sources.json');
    fs.writeFileSync(registryFile, registry);
    const [registryBlob = ''] = await store([registryFile.replaceAll('\\', '/')]);
    const rows = ['skills', 'upstream'].flatMap((root) => files.map((file, index) => (
      `${file.executable ? '100755' : '100644'} ${blobs[index]}\t${root}/${name}/${file.path}`)));
    rows.push(`100644 ${registryBlob}\tsources.json`);
    const env = { GIT_INDEX_FILE: path.join(temporary, 'index') };
    await git(output, repo, ['read-tree', base], { env });
    await git(output, repo, ['update-index', '-z', '--index-info'], { env, input: rows.map((row) => `${row}\0`).join('') });
    return await git(output, repo, ['write-tree'], { env });
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

/** A commit an interrupted earlier attempt already pushed, or a new one with the service identity. */
async function commitOnce(output: Output, repo: string, tree: string, parent: string, branch: string, message: string): Promise<string> {
  const pushed = await gitAnswer(repo, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}^{commit}`]);
  if (pushed && await gitAnswer(repo, ['log', '-1', '--format=%T %P', pushed]) === `${tree} ${parent}`) return pushed;
  return (await gitBytes(output, repo, ['commit-tree', tree, '-p', parent, '-F', '-'], { env: await serviceIdentity(repo), input: message }))
    .toString('utf8').trim();
}

/** Pushes a branch and makes sure one pull request with automatic merge exists for it. */
async function publishBranch(output: Output, repo: string, head: string, branch: string, title: string, body: string): Promise<void> {
  const hosting = new Hosting(output, repo);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await git(output, repo, ['-c', 'credential.interactive=false', 'fetch', '-q', 'origin']);
      if (await isAncestor(repo, head, `refs/remotes/origin/${MAIN}`)) {
        output.out(`${branch}: already merged`);
        return;
      }
      await git(output, repo, ['-c', 'credential.interactive=false', 'push', '-q', 'origin', `${head}:refs/heads/${branch}`]);
      const pull = await hosting.ensurePull(branch, title, body);
      await hosting.scheduleMerge(pull.number, head);
      output.out(`${branch}: pull request #${pull.number} scheduled ${pull.html_url ?? ''}`.trimEnd());
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      output.err(`WARNING: ${messageOf(error)}`);
      await sleep(1000);
    }
  }
}

async function register(output: Output, repo: string, name: string, source: Source, policy: string, skill: Fetched): Promise<void> {
  const machine = await machineName(repo);
  try { await git(output, repo, ['-c', 'credential.interactive=false', 'fetch', '-q', '--prune', 'origin']); } catch {
    throw new Failure('Current main is unavailable; server publication pending');
  }
  const shared = `refs/remotes/origin/${MAIN}`;
  await assertFormat(repo, shared);
  const main = await git(output, repo, ['rev-parse', `${shared}^{commit}`]);
  const registry = parseRegistry(await git(output, repo, ['show', `${main}:sources.json`]));
  if (Object.hasOwn(registry.skills, name) || await gitCode(repo, ['rev-parse', '--verify', '-q', `${main}:skills/${name}`]) === 0) {
    throw new Failure('Skill already registered; edit its entry explicitly');
  }
  const { content, executable } = hashFiles(skill.files);
  const entry: SkillEntry = {
    source, auto_update: policy === 'auto', revision: skill.revision, content_sha256: content, executable_sha256: executable,
  };
  registry.skills[name] = entry;
  const tree = await buildTree(output, repo, main, name, skill.files, `${JSON.stringify(registry, null, 2)}\n`);
  const branch = `agent-skills/server/${machine}/register-${name}-${tree.slice(0, 12)}`;
  const title = `Register external skill ${name}`;
  const head = await commitOnce(output, repo, tree, main, branch, `${title}\n\nAgent-Skills-Server: ${machine}\n`);
  await publishBranch(output, repo, head, branch, title, 'Управляющее изменение выбранного сервера.');
  output.out(`Registered: ${name}`);
}

async function askPolicy(): Promise<string> {
  for (;;) {
    const answer = await ask('Применять совместимые обновления автоматически (auto) или подтверждать каждое (confirm)? ');
    if (answer === null) throw new Failure('Укажите политику обновлений: --policy auto или --policy confirm.');
    const policy = answer.trim().toLowerCase();
    if (policy === 'auto' || policy === 'confirm') return policy;
  }
}

async function addLink(output: Output, engine: string, repo: string, link: string, options: AddOptions): Promise<number> {
  let source = await parseLink(link);
  if (source.kind === 'git') {
    if (options.path) {
      const inside = (windows ? options.path.replaceAll('\\', '/') : options.path).replace(/^\/+|\/+$/g, '');
      source = { ...source, path: path.posix.normalize(inside || '.') };
    }
    if (options.ref) source = { ...source, ref: options.ref.startsWith('refs/') ? options.ref : `refs/heads/${options.ref}` };
  } else if (options.path || options.ref) throw new Failure('Ссылка ведёт на один файл: --path и --ref к ней не применяются.');
  checkSource(source);
  const skill = await fetchSkill(source);
  const main = skill.files.find((file) => file.path === 'SKILL.md');
  if (!main) throw new Failure('По этой ссылке нет SKILL.md.');
  const name = skillNameOf(main.data);
  if (options.name && options.name !== name) throw new Failure(`В SKILL.md указано имя ${name}, а не ${options.name}.`);
  checkName(name);
  checkWindowsPaths(skill.files.map((file) => file.path));
  if (skill.files.reduce((sum, file) => sum + file.data.length, 0) > MAX_SKILL) throw new Failure(TOO_LARGE);
  output.out(`Скилл ${name}: ${source.kind === 'url' ? source.url : `${source.url} ${source.ref} ${source.path}`}`);
  if (options.dryRun) {
    output.out('Проверка завершена без изменений.');
    return 0;
  }
  const policy = options.policy || await askPolicy();
  const lock = await libraryLock(output, repo, engine);
  if (!lock) throw new Failure('Another client/server operation is running on this copy; skipped');
  try { await register(output, repo, name, source, policy, skill); } finally { lock.release(); }
  return 0;
}

interface AddOptions {
  name?: string;
  policy?: string;
  path?: string;
  ref?: string;
  dryRun: boolean;
  publish: boolean;
}

export async function add(output: Output, engine: string, args: string[]): Promise<number> {
  const { values, positional } = parseOptions(args, ['name', 'policy', 'path', 'ref', 'library'], ['dryrun', 'nopublish', 'publish']);
  const [link] = positional;
  if (link === undefined || positional.length > 1) {
    output.err(ADD_USAGE);
    return 2;
  }
  const options: AddOptions = {
    name: values.get('name'),
    policy: values.get('policy'),
    path: values.get('path'),
    ref: values.get('ref'),
    dryRun: values.has('dryrun'),
    publish: !values.has('nopublish'),
  };
  if (options.policy && options.policy !== 'auto' && options.policy !== 'confirm') throw new Failure('The policy is auto or confirm.', 2);
  const repo = await resolveLibrary(values.get('library') ?? '');
  if (!isFolder(link)) return addLink(output, engine, repo, link, options);
  if (options.policy || options.path || options.ref) {
    throw new Failure('Для своей папки --policy, --path и --ref не нужны: у неё нет внешнего источника.');
  }
  return addFolder(output, engine, repo, link, options);
}
