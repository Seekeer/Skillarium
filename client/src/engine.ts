// The installed engine: versions/<version> of each release and "current", a link that
// schedules and the skillarium command always go through. Two previous versions are kept
// for rollback. The layout and the state files are those of 0.2.x.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readTar, readZip, unpack, type ArchiveFile } from './archive.ts';
import { configuredEntries, readConfig } from './config.ts';
import { gitAnswer } from './git.ts';
import { download } from './http.ts';
import { SUPPORTED_FORMAT, formatOf } from './library.ts';
import { tryLock, type Lock } from './locks.ts';
import { repairUpdates } from './schedule.ts';
import {
  Failure, homeDir, isFile, isFolder, isObject, messageOf, randomId, readText, rename, run, windows, type Output,
} from './system.ts';

const KEEP = 2;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;

export function engineHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.SKILLARIUM_HOME) return env.SKILLARIUM_HOME;
  return platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local'), 'Skillarium')
    : path.join(env.XDG_DATA_HOME || path.join(homeDir(), '.local', 'share'), 'skillarium');
}

const releasesUrl = (): string => process.env.SKILLARIUM_RELEASES || 'https://github.com/Seekeer/Skillarium/releases';
const apiUrl = (): string => process.env.SKILLARIUM_API || 'https://api.github.com/repos/Seekeer/Skillarium';

// --- Versions ----------------------------------------------------------------------------

/** Semantic version precedence: negative, zero or positive like a comparator. */
export function compareVersions(left: string, right: string): number {
  const x = VERSION.exec(left);
  const y = VERSION.exec(right);
  if (!x || !y) throw new Failure(`Invalid version: ${x ? right : left}`);
  for (let i = 1; i <= 3; i += 1) if (x[i] !== y[i]) return Number(x[i]) - Number(y[i]);
  if (x[4] === y[4]) return 0;
  if (x[4] === undefined) return 1;
  if (y[4] === undefined) return -1;
  const a = x[4].split('.');
  const b = y[4].split('.');
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const p = a[i];
    const q = b[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const numeric = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (numeric[0] && numeric[1]) return Number(p) - Number(q);
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export function versionOf(folder: string): string | null {
  try { return fs.readFileSync(path.join(folder, 'VERSION'), 'utf8').trim() || null; } catch { return null; }
}

function readState(home: string, name: string): string {
  try { return readText(path.join(home, name)).trim(); } catch { return ''; }
}

export type Channel = 'stable' | 'beta';

export function channelOf(home: string): Channel {
  return readState(home, 'channel') === 'beta' ? 'beta' : 'stable';
}

function parseChannel(value: string): Channel {
  if (value !== 'stable' && value !== 'beta') throw new Failure(`Unknown channel: ${value}`);
  return value;
}

/** Versions by their last activation, the newest last. */
function history(home: string): string[] {
  return readState(home, 'history').split(/\r?\n/).filter(Boolean);
}

function writeHistory(home: string, versions: string[]): void {
  fs.writeFileSync(path.join(home, 'history.new'), `${versions.join('\n')}\n`);
  rename(path.join(home, 'history.new'), path.join(home, 'history'));
}

function removeLink(link: string): void {
  // The link itself, never the folder it points to.
  if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
}

/** Points current at a version and records the order of activation. */
function activate(home: string, version: string): void {
  const current = path.join(home, 'current');
  const next = path.join(home, 'current.new');
  removeLink(next);
  if (windows) {
    fs.symlinkSync(path.join(home, 'versions', version), next, 'junction');
    // A junction cannot be renamed over another one: the gap is a few milliseconds.
    removeLink(current);
  } else fs.symlinkSync(path.join('versions', version), next);
  rename(next, current);
  writeHistory(home, [...history(home).filter((item) => item !== version), version]);
}

/** Keeps the current version, the two most recently active others and the Node they need. */
function prune(home: string): void {
  const current = versionOf(path.join(home, 'current'));
  const kept = new Set([...history(home).reverse().filter((item) => item !== current).slice(0, KEEP), ...current ? [current] : []]);
  const versions = path.join(home, 'versions');
  const remove = (folder: string): void => {
    // A running program keeps its folder; the next update tries again.
    try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* in use */ }
  };
  for (const name of fs.readdirSync(versions)) if (!name.startsWith('.') && !kept.has(name)) remove(path.join(versions, name));
  writeHistory(home, history(home).filter((item) => kept.has(item)));
  const runtimes = path.join(home, 'runtime');
  if (!isFolder(runtimes)) return;
  const needed = new Set([...kept].map((version) => readRuntime(path.join(versions, version))?.name));
  for (const name of fs.readdirSync(runtimes)) if (!name.startsWith('.') && !needed.has(name)) remove(path.join(runtimes, name));
}

function updateLock(home: string, engine: string): Lock {
  fs.mkdirSync(path.join(home, 'versions'), { recursive: true });
  const lock = tryLock(path.join(home, '.lock'), engine);
  if (!lock) throw new Failure('Another Skillarium update is running.');
  return lock;
}

// --- The Node of schedules and the command -------------------------------------------------

interface Runtime {
  /** Folder in runtime/. */
  name: string;
  archive: string;
  sha256: string;
}

/** The Node an engine is pinned to (client/runtime.txt); null for the engines of 0.2.x. */
export function readRuntime(engine: string): Runtime | null {
  const file = path.join(engine, 'client', 'runtime.txt');
  if (!isFile(file)) return null;
  const values = new Map(readText(file).split(/\r?\n/).filter(Boolean).map((line) => line.split(' ') as [string, string]));
  const version = values.get('node');
  const suffix = windows ? 'win-x64.zip' : 'linux-x64.tar.gz';
  const sha256 = values.get(suffix);
  if (!version || !sha256) throw new Failure(`Invalid runtime of the engine: ${file}`);
  return { name: `node-v${version}`, archive: `node-v${version}-${suffix}`, sha256 };
}

export const runtimeProgram = (home: string, runtime: Runtime): string => (
  path.join(home, 'runtime', runtime.name, windows ? 'node.exe' : 'node'));

/**
 * Downloads the Node an engine needs unless it is there. It comes from the release the
 * engine came from; nodejs.org has the same file for builds that were never released.
 */
export async function ensureRuntime(output: Output, home: string, engine: string): Promise<void> {
  const runtime = process.env.SKILLARIUM_NODE ? null : readRuntime(engine);
  if (!runtime || isFile(runtimeProgram(home, runtime))) return;
  output.out(`Downloading ${runtime.archive} (once per Node.js version)...`);
  const nodeVersion = runtime.name.slice('node-'.length);
  let archive: Buffer;
  try {
    archive = await download(`${releasesUrl()}/download/v${versionOf(engine)}/${runtime.archive}`);
  } catch {
    archive = await download(`https://nodejs.org/dist/${nodeVersion}/${runtime.archive}`);
  }
  if (crypto.createHash('sha256').update(archive).digest('hex') !== runtime.sha256) {
    throw new Failure(`Checksum mismatch for ${runtime.archive}; nothing changed.`);
  }
  const root = runtime.archive.replace(/\.(zip|tar\.gz)$/, '');
  const target = path.join(home, 'runtime', runtime.name);
  const incoming = path.join(home, 'runtime', `.incoming-${randomId(8)}`);
  fs.mkdirSync(incoming, { recursive: true });
  try {
    if (windows) {
      const files = readZip(archive, (name) => name === `${root}/node.exe` || name === `${root}/LICENSE`);
      unpack([...files].map((file) => ({ ...file, name: path.posix.basename(file.name) })), incoming);
    } else {
      // Unpacked in memory the archive takes half a gigabyte; servers may not have it.
      const file = path.join(incoming, runtime.archive);
      fs.writeFileSync(file, archive);
      const result = await run('tar', ['-xzf', file, '-C', incoming, '--strip-components=1', `${root}/bin/node`, `${root}/LICENSE`]);
      if (result.code !== 0) throw new Failure(`Cannot unpack ${runtime.archive}: ${result.stderr.toString('utf8').trim()}`);
      fs.renameSync(path.join(incoming, 'bin', 'node'), path.join(incoming, 'node'));
      fs.rmdirSync(path.join(incoming, 'bin'));
      fs.unlinkSync(file);
    }
    if (!isFile(path.join(incoming, path.basename(runtimeProgram(home, runtime))))) throw new Failure(`Broken archive: ${runtime.archive}`);
    // A run started at the same time may have finished first.
    try { fs.renameSync(incoming, target); } catch (error) { if (!isFile(runtimeProgram(home, runtime))) throw error; }
  } finally { fs.rmSync(incoming, { recursive: true, force: true }); }
}

// --- Releases -------------------------------------------------------------------------------

export interface ReleaseFile {
  file: string;
  url: string;
  sha512: string;
  size: number;
}

interface Feed {
  version: string;
  min: number;
  max: number;
  archive: ReleaseFile;
  document: string;
}

const isReleaseFile = (value: unknown): value is ReleaseFile => isObject(value) && typeof value.url === 'string'
  && typeof value.sha512 === 'string' && /^[0-9a-f]{128}$/.test(value.sha512) && Number.isInteger(value.size);

async function readFeed(channel: Channel, version: string): Promise<Feed> {
  let url = `${releasesUrl()}/latest/download/latest.json`;
  if (version) {
    if (!VERSION.test(version)) throw new Failure(`Invalid version: ${version}`);
    url = `${releasesUrl()}/download/v${version}/latest.json`;
  } else if (channel === 'beta') {
    const items: unknown = JSON.parse((await download(`${apiUrl()}/releases?per_page=20`, { Accept: 'application/vnd.github+json' })).toString('utf8'));
    const release = Array.isArray(items) ? items.filter(isObject).find((item) => !item.draft) : undefined;
    if (!release) throw new Failure('No Skillarium releases published.');
    url = `${releasesUrl()}/download/${String(release.tag_name)}/latest.json`;
  }
  const document = (await download(url)).toString('utf8');
  let feed: unknown;
  try { feed = JSON.parse(document); } catch { feed = null; }
  const engine = isObject(feed) && isObject(feed.engine) ? feed.engine[windows ? 'windows' : 'linux'] : undefined;
  const format = isObject(feed) && isObject(feed.format) ? feed.format : {};
  if (!isObject(feed) || typeof feed.version !== 'string' || !VERSION.test(feed.version) || !isReleaseFile(engine)
    || !Number.isInteger(format.max) || !Number.isInteger(format.min ?? 1)) throw new Failure(`Invalid release feed: ${url}`);
  return { version: feed.version, min: Number(format.min ?? 1), max: Number(format.max), archive: engine, document };
}

/** Downloads a file of a release and checks its size and checksum. */
export async function downloadRelease(file: ReleaseFile): Promise<Buffer> {
  const data = await download(file.url);
  if (data.length !== file.size || crypto.createHash('sha512').update(data).digest('hex') !== file.sha512) {
    throw new Failure(`Checksum mismatch for ${file.url}; nothing changed.`);
  }
  return data;
}

/**
 * Every library this machine uses: the connected ones, plus SKILLARIUM_LIBRARY when it is a
 * folder outside them (a name there means one of the connected libraries).
 */
function usedLibraries(): string[] {
  const entries = configuredEntries(readConfig());
  const paths = entries.map((item) => item.path);
  const override = process.env.SKILLARIUM_LIBRARY;
  const named = override && !/[\\/:]/.test(override) && entries.some((item) => item.name === override);
  if (override && !named && !paths.includes(override)) paths.push(override);
  return paths;
}

/** Highest format of the library working tree and its shared branch; null without a library. */
async function usedFormat(library: string): Promise<number | null> {
  const file = path.join(library, 'agent-skills.json');
  if (!isFile(file)) return null;
  const formats: number[] = [];
  for (const text of [readText(file), await gitAnswer(library, ['show', '@{upstream}:agent-skills.json']).catch(() => null)]) {
    try { if (text) formats.push(formatOf(text)); } catch { /* an unreadable one says nothing */ }
  }
  return formats.length ? Math.max(...formats) : null;
}

/** A release is installed only when it understands every connected library. */
async function isCompatible(output: Output, feed: Feed): Promise<boolean> {
  let ok = true;
  for (const library of usedLibraries()) {
    const format = await usedFormat(library);
    if (format === null || (format <= feed.max && format >= feed.min)) continue;
    const range = format > feed.max ? `supports library format up to ${feed.max}` : `needs library format ${feed.min} or newer`;
    output.err(`WARNING: Skillarium ${feed.version} ${range}; the library has ${format} (${library}). Skipped.`);
    ok = false;
  }
  return ok;
}

/** Unpacks a release into versions/ and brings its Node, unless they are there already. */
async function fetchVersion(output: Output, home: string, feed: Feed): Promise<void> {
  const target = path.join(home, 'versions', feed.version);
  if (versionOf(target) === null) {
    const archive = await downloadRelease(feed.archive);
    await placeVersion(home, feed.version, (folder) => {
      let files: Iterable<ArchiveFile>;
      try {
        files = [...windows ? readZip(archive) : readTar(zlib.gunzipSync(archive))];
      } catch (error) { throw new Failure(`Broken archive: ${feed.archive.url} (${messageOf(error)})`); }
      unpack(files, folder);
      // The feed stays with the version: the server pins the library's PR check to it.
      fs.writeFileSync(path.join(folder, 'release.json'), feed.document);
    });
  }
  await ensureRuntime(output, home, target);
}

/** Fills a new folder and moves it into place, so a version is either complete or absent. */
async function placeVersion(home: string, version: string, fill: (folder: string) => void): Promise<void> {
  const versions = path.join(home, 'versions');
  const incoming = path.join(versions, `.incoming-${randomId(8)}`);
  const folder = path.join(incoming, 'engine');
  fs.mkdirSync(folder, { recursive: true });
  try {
    fill(folder);
    if (versionOf(folder) !== version) throw new Failure(`Broken engine ${version}.`);
    const target = path.join(versions, version);
    fs.rmSync(target, { recursive: true, force: true });
    rename(folder, target);
  } finally { fs.rmSync(incoming, { recursive: true, force: true }); }
}

/** The skillarium command: it runs the launcher of whatever engine is current. */
function installCommand(output: Output, home: string): void {
  const folder = windows ? path.join(home, 'bin') : process.env.SKILLARIUM_BIN || path.join(homeDir(), '.local', 'bin');
  fs.mkdirSync(folder, { recursive: true });
  if (windows) {
    // Its own location instead of a written path: a .cmd file cannot hold every user name.
    fs.writeFileSync(path.join(folder, 'skillarium.cmd'), '@echo off\r\nrem Managed by Skillarium\r\n'
      + 'for %%I in ("%~dp0..") do set "SKILLARIUM_HOME=%%~fI"\r\n'
      + 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SKILLARIUM_HOME%\\current\\scripts\\skillarium.ps1" %*\r\n');
    return;
  }
  const command = path.join(folder, 'skillarium');
  fs.writeFileSync(`${command}.new`, `#!/usr/bin/env bash
# Managed by Skillarium
export SKILLARIUM_HOME='${home.replaceAll("'", "'\\''")}'
exec bash "$SKILLARIUM_HOME/current/scripts/skillarium.sh" "$@"
`, { mode: 0o755 });
  fs.renameSync(`${command}.new`, command);
  if (!(process.env.PATH ?? '').split(':').includes(folder)) output.err(`Add ${folder} to PATH to run skillarium from any shell.`);
}

// --- Commands ----------------------------------------------------------------------------------

export interface InstallOptions {
  version?: string;
  channel?: string;
}

export async function install(output: Output, engine: string, options: InstallOptions = {}): Promise<void> {
  const home = engineHome();
  const channel = parseChannel(options.channel || channelOf(home));
  const lock = updateLock(home, engine);
  try {
    const feed = await readFeed(channel, options.version ?? '');
    if (!await isCompatible(output, feed)) throw new Failure(`Skillarium ${feed.version} cannot read this library; nothing installed.`);
    await fetchVersion(output, home, feed);
    activate(home, feed.version);
    fs.writeFileSync(path.join(home, 'channel'), `${channel}\n`);
    fs.rmSync(path.join(home, 'skip'), { force: true });
    installCommand(output, home);
    prune(home);
    output.out(`INSTALLED: Skillarium ${feed.version} in ${path.join(home, 'current')}`);
  } finally { lock.release(); }
}

export async function selfUpdate(output: Output, engine: string, options: InstallOptions = {}): Promise<void> {
  const home = engineHome();
  const channel = parseChannel(options.channel || channelOf(home));
  const lock = updateLock(home, engine);
  try {
    fs.writeFileSync(path.join(home, 'channel'), `${channel}\n`);
    const current = versionOf(path.join(home, 'current'));
    const feed = await readFeed(channel, '');
    if (current && compareVersions(feed.version, current) <= 0) output.out(`Up to date: Skillarium ${current} (${channel})`);
    else if (feed.version === readState(home, 'skip')) {
      output.err(`Skillarium ${feed.version} was rolled back; skipped until a newer release.`);
    } else if (await isCompatible(output, feed)) {
      await fetchVersion(output, home, feed);
      activate(home, feed.version);
      prune(home);
      output.out(`UPDATED: Skillarium ${current ?? 'none'} -> ${feed.version}`);
    }
  } finally { lock.release(); }
  await followEngine(output, home);
}

async function followEngine(output: Output, home: string): Promise<void> {
  try { await repairUpdates(output, home); } catch (error) {
    output.err(`WARNING: Self-update task unchanged: ${messageOf(error)}`);
  }
}

export async function rollback(output: Output, engine: string): Promise<void> {
  const home = engineHome();
  const lock = updateLock(home, engine);
  try {
    const current = versionOf(path.join(home, 'current'));
    if (!current) throw new Failure('Skillarium is not installed.');
    const skipped = readState(home, 'skip');
    // A version rolled back before is not a target either.
    const previous = history(home).reverse()
      .find((item) => item !== current && item !== skipped && versionOf(path.join(home, 'versions', item)) !== null);
    if (!previous) throw new Failure('No previous version to roll back to.');
    fs.writeFileSync(path.join(home, 'skip'), `${current}\n`);
    activate(home, previous);
    output.out(`ROLLED BACK: Skillarium ${current} -> ${previous}; ${current} is skipped until a newer release`);
  } finally { lock.release(); }
  await followEngine(output, home);
}

export async function showEngineStatus(output: Output): Promise<void> {
  const home = engineHome();
  output.out(`Skillarium: ${versionOf(path.join(home, 'current')) ?? 'not installed'} (${channelOf(home)}) in ${home}`);
  const versions = path.join(home, 'versions');
  if (isFolder(versions)) {
    output.out(`Installed versions: ${fs.readdirSync(versions).filter((name) => !name.startsWith('.')).join(' ')}`);
  }
  const skipped = readState(home, 'skip');
  if (skipped) output.out(`Skipped after rollback: ${skipped}`);
  const libraries = usedLibraries();
  if (!libraries.length) output.out('Library: not configured');
  for (const library of libraries) {
    const format = await usedFormat(library);
    const mode = format !== null && format > SUPPORTED_FORMAT ? 'read-only (update Skillarium)' : 'normal';
    output.out(`Library: ${library}; format ${format ?? 'unknown'}, engine supports ${SUPPORTED_FORMAT}; mode: ${mode}`);
  }
}

/** The engine schedules and links go through; null before the first installation. */
export function installedEngine(): string | null {
  const current = path.join(engineHome(), 'current');
  return versionOf(current) === null ? null : current;
}

/**
 * The app carries the engine of its own release: it becomes current unless current is
 * already newer (a beta self-update), so the app never downgrades it. Returns the engine
 * to use, or null when the app carries none.
 */
export async function deployBundledEngine(bundled: string, home = engineHome()): Promise<string | null> {
  const version = versionOf(bundled);
  if (!version || !VERSION.test(version)) return null;
  fs.mkdirSync(path.join(home, 'versions'), { recursive: true });
  if (versionOf(path.join(home, 'versions', version)) !== version) {
    await placeVersion(home, version, (folder) => fs.cpSync(bundled, folder, { recursive: true }));
  }
  const installed = versionOf(path.join(home, 'current'));
  if (!installed || !VERSION.test(installed) || compareVersions(version, installed) > 0) {
    activate(home, version);
    prune(home);
  }
  return path.join(home, 'current');
}
