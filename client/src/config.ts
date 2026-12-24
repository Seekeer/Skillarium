// Which libraries this machine uses. The configuration lists the connected ones in
// priority order ("libraries", or the legacy single "library"); a command may name one.
import fs from 'node:fs';
import path from 'node:path';
import { gitAnswer } from './git.ts';
import {
  Failure, canonicalPath, configFile, isFile, isFolder, isObject, readText, samePath, withoutSlash, writeText,
} from './system.ts';

export interface ConfiguredLibrary {
  name: string;
  path: string;
  url: string;
}

/** A library whose skills reach this machine. */
export interface CatalogLibrary extends ConfiguredLibrary {
  repoId: string | null;
  available: boolean;
  configured: boolean;
  skills: string[];
}

export function isLibrary(folder: string): boolean {
  return Boolean(folder) && isFile(path.join(folder, 'sources.json')) && isFile(path.join(folder, 'agent-skills.json'));
}

/** Null without a configuration; an unreadable one must not look like "nothing connected". */
export function readConfig(): Record<string, unknown> | null {
  const file = configFile();
  if (!fs.existsSync(file)) return null;
  let config: unknown;
  try { config = JSON.parse(readText(file)); } catch { config = null; }
  if (!isObject(config)) throw new Failure(`Invalid Skillarium configuration: ${file}`);
  return config;
}

/** Entries as written: names and URLs may be empty. */
export function configuredEntries(config: Record<string, unknown> | null): ConfiguredLibrary[] {
  if (Array.isArray(config?.libraries)) {
    return config.libraries.filter(isObject)
      .filter((item) => typeof item.path === 'string' && item.path)
      .map((item) => ({ name: String(item.name ?? ''), path: String(item.path), url: String(item.url ?? '') }));
  }
  if (typeof config?.library === 'string' && config.library) return [{ name: '', path: config.library, url: '' }];
  return [];
}

export async function configuredLibraries(): Promise<ConfiguredLibrary[]> {
  return Promise.all(configuredEntries(readConfig()).map(async (item) => ({ ...item, name: item.name || await repositoryName(item.path) })));
}

/** True once a configuration names its libraries, even none: every library was disconnected. */
export function librariesConfigured(): boolean {
  const config = readConfig();
  return Boolean(config && ((config.libraries !== undefined && config.libraries !== null) || config.library));
}

/** Skill name -> library name chosen on this machine over the order of the list. */
export function preferredLibraries(): Map<string, string> {
  const prefer = readConfig()?.prefer;
  return new Map(isObject(prefer) ? Object.entries(prefer).map(([skill, library]) => [skill, String(library)]) : []);
}

/** "library" keeps naming the first library for older engines and apps; other fields stay. */
export function writeConfig(libraries: ConfiguredLibrary[], prefer = preferredLibraries()): void {
  const config: Record<string, unknown> = { ...readConfig() };
  config.libraries = libraries.map(({ name, path: folder, url }) => ({ name, path: folder, url }));
  if (libraries[0]) config.library = libraries[0].path;
  else delete config.library;
  if (prefer.size) config.prefer = Object.fromEntries([...prefer].sort(([a], [b]) => (a < b ? -1 : 1)));
  else delete config.prefer;
  const file = configFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeText(file, `${JSON.stringify(config, null, 2)}\n`);
}

// --- Names ---------------------------------------------------------------------

/**
 * owner/name of a library URL: the same for every colleague, unlike the local name.
 * A local remote (a folder) counts too: its last two parts.
 */
export function repoIdOf(url: string): string | null {
  const text = url.trim().replaceAll('\\', '/').replace(/\/+$/, '').replace(/\.git$/, '');
  const match = /[/:]([^/:]+)\/([^/:]+)$/.exec(text);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Origin URL of a clone. Git ignores the configuration of a folder that belongs to another
 * owner; reading the file itself still tells which library it is.
 */
export async function originOf(folder: string): Promise<string> {
  const url = await gitAnswer(folder, ['config', '--get', 'remote.origin.url']).catch(() => null);
  if (url) return url;
  const file = path.join(folder, '.git', 'config');
  return isFile(file) ? await gitAnswer(null, ['config', '--file', file, '--get', 'remote.origin.url']) ?? '' : '';
}

export async function repoIdOfClone(folder: string): Promise<string | null> {
  const url = await originOf(folder);
  return url ? repoIdOf(url) : null;
}

async function repositoryName(folder: string): Promise<string> {
  return (await repoIdOfClone(folder))?.split('/')[1] ?? path.basename(withoutSlash(folder));
}

/** Name for a folder not yet in the list: its repository, else its folder, numbered when taken. */
export async function newLibraryName(folder: string, taken: string[]): Promise<string> {
  let name = await repositoryName(folder);
  if (taken.includes(name)) name = path.basename(withoutSlash(folder));
  const base = name;
  for (let number = 2; taken.includes(name); number += 1) name = `${base}-${number}`;
  return name;
}

// --- The library of a command ----------------------------------------------------

/**
 * The library a command works with: the one given (a folder or a connected library's
 * name), SKILLARIUM_LIBRARY, else the first connected one that is there: an unavailable
 * library (a disconnected drive) must not block the others.
 */
export async function resolveLibrary(given: string): Promise<string> {
  let candidate = given || process.env.SKILLARIUM_LIBRARY || '';
  if (candidate && !/[\\/:]/.test(candidate)) {
    candidate = (await configuredLibraries()).find((item) => item.name === candidate)?.path ?? candidate;
  }
  if (!candidate) {
    const entries = configuredEntries(readConfig());
    candidate = (entries.find((item) => isLibrary(item.path)) ?? entries[0])?.path ?? '';
  }
  if (!candidate) {
    throw new Failure(`Skill library not found: pass --library <folder> or connect one with skillarium client (${configFile()})`);
  }
  if (!isFolder(candidate) || !isLibrary(candidate)) throw new Failure(`Not a skill library: ${candidate}`);
  return canonicalPath(candidate);
}

/** A library given explicitly; '' when the command covers the connected ones. */
export function explicitLibrary(given: string): boolean {
  return Boolean(given || process.env.SKILLARIUM_LIBRARY);
}

/**
 * Every library whose skills reach this machine, in priority order: the connected ones
 * and, when it is not one of them, the library this command was given (last).
 */
export async function catalogLibraries(current: string): Promise<CatalogLibrary[]> {
  const result: CatalogLibrary[] = [];
  for (const item of await configuredLibraries()) {
    const available = isLibrary(item.path);
    const folder = available ? canonicalPath(item.path) : item.path;
    const repoId = (available ? await repoIdOfClone(folder) : null) ?? repoIdOf(item.url);
    result.push({ ...item, path: folder, repoId, available, configured: true, skills: [] });
  }
  if (current && !result.some((item) => samePath(item.path, current))) {
    const name = await newLibraryName(current, result.map((item) => item.name));
    result.push({ name, path: current, url: '', repoId: await repoIdOfClone(current), available: true, configured: false, skills: [] });
  }
  return result;
}
