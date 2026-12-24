// The machine: folders, messages, processes and small file helpers.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const windows = process.platform === 'win32';

/** Expected refusal: its message is shown as is, without a stack. */
export class Failure extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Where the client writes: the terminal for the command, a list for the app. */
export interface Output {
  out(line: string): void;
  err(line: string): void;
  json(value: unknown): void;
}

/** Writes everything at once, so the order of both streams is kept and an exit loses nothing. */
function writeAll(descriptor: 1 | 2, text: string): void {
  const stream = descriptor === 1 ? process.stdout : process.stderr;
  // Only the stream knows how to show Cyrillic letters in a Windows console.
  if (stream.isTTY) {
    stream.write(text);
    return;
  }
  const bytes = Buffer.from(text, 'utf8');
  for (let at = 0; at < bytes.length;) {
    try {
      at += fs.writeSync(descriptor, bytes, at);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EPIPE' || code === 'EOF') return; // nobody reads any more
      if (code !== 'EAGAIN') throw error;
      pause(10);
    }
  }
}

export class Terminal implements Output {
  out(line: string): void {
    writeAll(1, `${line}\n`);
  }

  err(line: string): void {
    writeAll(2, `${line}\n`);
  }

  json(value: unknown): void {
    writeAll(1, `${JSON.stringify(value)}\n`);
  }
}

export const silent: Output = { out() {}, err() {}, json() {} };

/** Collects the messages and the JSON answer of one call of the app. */
export class Collected implements Output {
  readonly messages: string[] = [];
  value: unknown = null;

  private add(line: string): void {
    for (const part of line.split(/\r?\n/)) if (part.trim()) this.messages.push(part.trim());
  }

  out(line: string): void {
    this.add(line);
  }

  err(line: string): void {
    this.add(line);
  }

  json(value: unknown): void {
    this.value = value;
  }
}

// --- Folders -------------------------------------------------------------------

export function homeDir(): string {
  return (windows ? process.env.USERPROFILE : process.env.HOME) || os.homedir();
}

function localAppData(): string {
  return process.env.LOCALAPPDATA || path.join(homeDir(), 'AppData', 'Local');
}

export function configFile(): string {
  return windows
    ? path.join(process.env.APPDATA || path.join(homeDir(), 'AppData', 'Roaming'), 'Skillarium', 'config.json')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config'), 'skillarium', 'config.json');
}

/** Copies of external sources; on Windows also the local state. */
export function cacheDir(): string {
  return windows ? path.join(localAppData(), 'agent-skills')
    : path.join(process.env.XDG_CACHE_HOME || path.join(homeDir(), '.cache'), 'agent-skills');
}

/** Bindings and link ownership: local, never published. */
export function stateDir(): string {
  return windows ? cacheDir()
    : path.join(process.env.XDG_STATE_HOME || path.join(homeDir(), '.local', 'state'), 'agent-skills');
}

/** A program of Windows itself, never another one found earlier in PATH. */
export function system32(name: string): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
}

// --- Processes -----------------------------------------------------------------

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
}

/**
 * A program of PATH on Windows, as a full path: started by its bare name it would first be
 * looked for in the current folder, which may be anyone's project.
 */
function findProgram(name: string): string {
  if (!windows || path.isAbsolute(name)) return name;
  const folders = (process.env.PATH ?? '').split(path.delimiter).map((folder) => folder.replace(/^"|"$/g, '')).filter(path.isAbsolute);
  const found = folders.map((folder) => path.join(folder, `${name}.exe`)).find(isFile);
  if (!found) throw new Failure(`${name} is not installed or not in PATH.`);
  return found;
}

/** Runs a program without a console window; a program that cannot start is a Failure. */
export function run(file: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(findProgram(file), args, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      const missing = error.code === 'ENOENT' && (!options.cwd || fs.existsSync(options.cwd));
      reject(new Failure(missing ? `${file} is not installed or not in PATH.` : `Cannot run ${file}: ${error.message}`));
    });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
    // A program that ends without reading its input is judged by its exit code.
    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
  });
}

/** Blocks for a moment: only for retries of a single file operation. */
function pause(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, milliseconds); });

// --- Files ---------------------------------------------------------------------

export function readText(file: string): string {
  const text = fs.readFileSync(file, 'utf8');
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

export function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function isFolder(folder: string): boolean {
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
}

export function randomId(bytes = 16): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Renames; Windows refuses for a moment while an antivirus or an indexer looks at the file. */
export function rename(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!windows || attempt === 10 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      pause(50);
    }
  }
}

/** Replaces a file in one step; a read-only file is refused, not replaced. */
export function writeText(file: string, text: string): void {
  if (fs.existsSync(file)) fs.accessSync(file, fs.constants.W_OK);
  const temporary = `${file}.${process.pid}.${randomId(4)}.tmp`;
  try {
    fs.writeFileSync(temporary, text);
    rename(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Comparable time of the status files: seconds, UTC. */
export function timestamp(): string {
  return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
}

// --- Paths ---------------------------------------------------------------------

/** Windows paths ignore case. */
export const pathKey = (value: string): string => (windows ? value.toLowerCase() : value);

export function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

export function isInside(folder: string, target: string): boolean {
  return pathKey(target).startsWith(pathKey(withoutSlash(folder) + path.sep));
}

/** The folder itself or anything in it. */
export function covers(folder: string, target: string): boolean {
  return samePath(withoutSlash(folder), withoutSlash(target)) || isInside(folder, target);
}

export function withoutSlash(value: string): string {
  const root = path.parse(value).root;
  let result = value;
  while (result.length > root.length && /[\\/]$/.test(result)) result = result.slice(0, -1);
  return result;
}

/**
 * One spelling of an existing folder. Linux: the physical path. Windows: links are kept,
 * only 8.3 names (C:\Users\ABCDEF~1) become long ones, because link targets are stored
 * and compared as text.
 */
export function canonicalPath(value: string): string {
  if (!windows) return fs.realpathSync(value);
  const full = withoutSlash(path.resolve(value));
  if (!full.includes('~')) return full;
  const { root } = path.parse(full);
  let result = root;
  for (const part of full.slice(root.length).split('\\')) {
    let name = part;
    const here = path.join(result, part);
    if (part.includes('~') && fs.lstatSync(here, { throwIfNoEntry: false })?.isSymbolicLink() === false) {
      name = path.basename(fs.realpathSync.native(here));
    }
    result = path.join(result, name);
  }
  return withoutSlash(result);
}

/** The entry of a path-keyed table, whatever the case of its key on Windows. */
export function findKey(table: Record<string, unknown>, key: string): string | undefined {
  if (Object.hasOwn(table, key)) return key;
  return windows ? Object.keys(table).find((item) => samePath(item, key)) : undefined;
}

/** Byte order, the same on every machine. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
