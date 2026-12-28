// The client: the program of the engine this app carries (client/dist). Every change of files
// and Git is one of its commands; the app itself only reads a few small state files.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Answer, ConfiguredLibrary } from '../shared/client.ts';

const windows = process.platform === 'win32';
const MACHINES: Partial<Record<NodeJS.Architecture, string>> = { x64: 'x86_64', arm64: 'aarch64' };

export function clientProgram(engine: string): string {
  return path.join(engine, 'client', 'dist', windows ? 'skillarium.exe' : `skillarium-${MACHINES[process.arch] ?? process.arch}`);
}

interface Call {
  /** The folder whose files schedules and links go through; by default the engine of the program. */
  engine?: string;
  /** Standard input: what does not belong on a command line. */
  input?: string;
}

/**
 * Runs a command of the client and gives its answer: SKILLARIUM_ANSWER asks for one JSON
 * document with the exit code, the JSON the command prints and its messages.
 */
export function callClient<T>(carried: string, args: string[], { engine, input = '' }: Call = {}): Promise<Answer<T>> {
  const env = { ...process.env, SKILLARIUM_ANSWER: 'json', ...(engine ? { SKILLARIUM_ENGINE: engine } : {}) };
  return new Promise<Answer<T>>((resolve, reject) => {
    // Windows refuses a damaged program right here, not in an event.
    const child = spawn(clientProgram(carried), args, { env, windowsHide: true });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      try { resolve(JSON.parse(Buffer.concat(output).toString('utf8')) as Answer<T>); } catch {
        reject(new Error(`код ${code} ${Buffer.concat(errors).toString('utf8')}`.trim()));
      }
    });
    child.stdin.on('error', () => {}); // a command that does not read it
    child.stdin.end(input);
  }).catch((error: Error) => ({ code: 1, json: null, messages: [`Клиент Skillarium не ответил: ${error.message}`] }));
}

// --- Files the client writes ---------------------------------------------------------------

export function engineHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SKILLARIUM_HOME) return env.SKILLARIUM_HOME;
  return windows ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Skillarium')
    : path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'skillarium');
}

/** The first line of a small file, or null. */
function readLine(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8').trim() || null; } catch { return null; }
}

export const versionOf = (engine: string): string | null => readLine(path.join(engine, 'VERSION'));

export const channelOf = (home: string): 'stable' | 'beta' => (readLine(path.join(home, 'channel')) === 'beta' ? 'beta' : 'stable');

export function isLibrary(folder: string): boolean {
  return Boolean(folder) && ['sources.json', 'agent-skills.json'].every((name) => (
    fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.isFile() ?? false));
}

function configFile(env: NodeJS.ProcessEnv = process.env): string {
  return windows ? path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Skillarium', 'config.json')
    : path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'skillarium', 'config.json');
}

/** Connected libraries as written; the app starts even with a configuration it cannot read. */
export function connectedLibraries(): ConfiguredLibrary[] {
  let config: { library?: unknown; libraries?: unknown };
  try { config = JSON.parse(fs.readFileSync(configFile(), 'utf8').replace(/^\uFEFF/, '')) ?? {}; } catch { return []; }
  const text = (value: unknown): string => (typeof value === 'string' ? value : '');
  const items: unknown[] = Array.isArray(config.libraries) ? config.libraries : [{ path: config.library }];
  return items.map((item) => (item ?? {}) as Partial<ConfiguredLibrary>)
    .map((item) => ({ name: text(item.name), path: text(item.path), url: text(item.url) })).filter((item) => item.path);
}
