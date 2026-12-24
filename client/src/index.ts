// What the app takes from the client. It runs in the main process of the app: every call
// answers with an exit code, the JSON the command would print and its messages.
import { reportFailure } from './cli.ts';
import type { ConflictResolution } from './conflicts.ts';
import { connect, type ConnectOptions } from './connect.ts';
import { runProjects } from './projects.ts';
import { Collected } from './system.ts';

export type {
  GlobalChoice, LastProjectDecision, LibraryStatus, ProjectSkillStatus, ProjectStatus, SkillStatus, StatusReport, UpdatePolicy,
} from './bindings.ts';
export { configuredEntries, isLibrary, readConfig, type ConfiguredLibrary } from './config.ts';
export type { ConflictFile, ConflictReport, ConflictResolution } from './conflicts.ts';
export type { ConnectOptions } from './connect.ts';
export { channelOf, deployBundledEngine, engineHome, versionOf, type Channel } from './engine.ts';
export { useSystemProxy } from './http.ts';
export { useLockHelper } from './locks.ts';
export { SKILL_NAME } from './library.ts';
export { Terminal } from './system.ts';

export interface Answer<T = unknown> {
  code: number;
  json: T | null;
  messages: string[];
}

async function collect<T>(action: (output: Collected) => Promise<number>): Promise<Answer<T>> {
  const output = new Collected();
  let code: number;
  try { code = await action(output); } catch (error) { code = reportFailure(output, error); }
  return { code, json: output.value as T | null, messages: output.messages };
}

/**
 * A command of the "Projects" screen. library: a folder or a connected library's name;
 * without it the command takes the first connected library that is there. Links and
 * bindings always cover every connected library.
 */
export function callProjects<T>(library: string, args: string[], resolution?: ConflictResolution): Promise<Answer<T>> {
  return collect((output) => runProjects(output, library, args, resolution));
}

/** Connects this machine to a library; the app is installed already. */
export function callConnect(engine: string, options: ConnectOptions): Promise<Answer> {
  return collect(async (output) => {
    await connect(output, engine, { ...options, fromApp: true });
    return 0;
  });
}
