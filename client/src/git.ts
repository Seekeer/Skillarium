// Git as the user has it. Nothing here asks for a password: scheduled runs have no one to answer.
import { Failure, run, type Output, type RunResult } from './system.ts';

export interface GitOptions {
  env?: Record<string, string>;
  input?: string | Buffer;
}

function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'Never',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -oBatchMode=yes -oConnectTimeout=15',
    ...extra,
  };
}

const text = (value: Buffer): string => value.toString('utf8').replace(/[\r\n]+$/, '');

/** Runs Git and returns whatever happened. */
export function tryGit(folder: string | null, args: string[], options: GitOptions = {}): Promise<RunResult> {
  return run('git', [...(folder ? ['-C', folder] : []), ...args], { env: environment(options.env), input: options.input });
}

/** Exit code alone, for questions Git answers with it. */
export async function gitCode(folder: string, args: string[]): Promise<number> {
  return (await tryGit(folder, args)).code;
}

/** Output, or null when Git refuses. */
export async function gitAnswer(folder: string | null, args: string[]): Promise<string | null> {
  const result = await tryGit(folder, args);
  return result.code === 0 ? text(result.stdout) : null;
}

/** Git's own words without credentials of a URL. */
export function reasonOf(result: RunResult, lines = 8): string {
  const words = result.stderr.toString('utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return words.slice(-lines).join('\n').replace(/(?<=:\/\/)[^/@\s]+@/g, '');
}

export async function gitBytes(output: Output, folder: string | null, args: string[], options: GitOptions = {}): Promise<Buffer> {
  const result = await tryGit(folder, args, options);
  const words = reasonOf(result, Infinity);
  if (words) output.err(words);
  if (result.code !== 0) {
    // The reason also goes into the failure: the synchronization status keeps it for the
    // app and `skillarium libraries`.
    const reason = reasonOf(result);
    throw new Failure(reason ? `git failed (exit ${result.code}): ${reason}` : `git failed (exit ${result.code}).`);
  }
  return result.stdout;
}

/** Output of a command that has to succeed; Git's messages are passed on. */
export async function git(output: Output, folder: string | null, args: string[], options: GitOptions = {}): Promise<string> {
  return text(await gitBytes(output, folder, args, options));
}

export async function gitLines(output: Output, folder: string, args: string[]): Promise<string[]> {
  return (await git(output, folder, args)).split(/\r?\n/).filter(Boolean);
}

/** Paths printed with -z. */
export async function gitPaths(output: Output, folder: string, args: string[]): Promise<string[]> {
  return (await gitBytes(output, folder, args)).toString('utf8').split('\0').filter(Boolean);
}
