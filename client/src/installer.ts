// The hourly run and its installation: fetch and publish every connected library, bring
// the links to the saved choices, keep the schedule on this engine.
import fs from 'node:fs';
import path from 'node:path';
import { Bindings, bindingsLock } from './bindings.ts';
import {
  configuredLibraries, explicitLibrary, isLibrary, librariesConfigured, newLibraryName, originOf, resolveLibrary, writeConfig,
} from './config.ts';
import { SKILL_NAME, gitPath, skillFolder } from './library.ts';
import { createLink, globalLinks, linkInfo, replaceLink } from './links.ts';
import { tryLock, type Lock } from './locks.ts';
import { installSync, repairSync } from './schedule.ts';
import { syncRepository, writeSyncStatus } from './sync.ts';
import { Failure, canonicalPath, isFile, isFolder, messageOf, samePath, type Output } from './system.ts';

export type InstallerMode = 'install' | 'sync' | 'link';

export async function libraryLock(output: Output, repo: string, engine: string): Promise<Lock | null> {
  return tryLock(await gitPath(output, repo, 'agent-skills-sync.lock'), engine);
}

/** Nothing is connected any more, unlike a machine that never was. */
export async function nothingConnected(given: string): Promise<boolean> {
  return !explicitLibrary(given) && librariesConfigured() && !(await configuredLibraries()).length;
}

type Outcome = 'done' | 'busy' | 'failed';

/** Fetches and publishes one library; its failure is recorded without stopping the others. */
async function syncLibrary(output: Output, repo: string, engine: string): Promise<Outcome> {
  let lock: Lock | null = null;
  try {
    // Git may refuse the clone already here.
    lock = await libraryLock(output, repo, engine);
    if (!lock) {
      output.out(`Another sync of ${repo} is running; skipped.`);
      return 'busy';
    }
    await syncRepository(output, repo);
    await writeSyncStatus(output, repo, null);
    return 'done';
  } catch (error) {
    output.err(`WARNING: ${messageOf(error)} (${repo})`);
    await writeSyncStatus(output, repo, messageOf(error));
    return 'failed';
  } finally { lock?.release(); }
}

/**
 * Skills of the engine itself (client/skills/<name>), linked through the engine path so
 * they follow its updates. A library skill of the same name wins; a link left dangling by a
 * skill the library dropped, or one into another engine copy, is replaced.
 */
function linkBuiltinSkills(output: Output, engine: string, repo: string, bindings: Bindings): boolean {
  const root = path.join(engine, 'client', 'skills');
  if (!isFolder(root)) return true;
  let ok = true;
  for (const name of fs.readdirSync(root)) {
    if (!SKILL_NAME.test(name) || !isFile(path.join(root, name, 'SKILL.md'))) continue;
    if (fs.existsSync(skillFolder(repo, name)) || bindings.hasSkill(name)) continue;
    const target = path.join(root, name);
    for (const link of globalLinks(name)) {
      try {
        const info = linkInfo(link);
        if (info?.target && samePath(info.target, target)) continue;
        if (!info) createLink(link, target);
        else {
          const builtin = info.target !== null && samePath(info.target.split(path.sep).slice(-3).join(path.sep), path.join('client', 'skills', name));
          if (info.target === null || (fs.existsSync(info.target) && !builtin)) throw new Failure(`CONFLICT (kept): ${link}`);
          replaceLink(link, target, info.target);
        }
        output.out(`LINKED: ${link}`);
      } catch (error) {
        output.err(`WARNING: ${messageOf(error)}`);
        ok = false;
      }
    }
  }
  return ok;
}

export async function runInstaller(output: Output, engine: string, mode: InstallerMode, given = ''): Promise<number> {
  if (mode !== 'install' && await nothingConnected(given)) {
    output.out('No library is connected; nothing to sync.');
    return 0;
  }
  const repo = await resolveLibrary(given);
  // Without an explicit library a synchronization covers every connected library. A
  // disconnected one must not come back through a run that only started with it.
  const explicit = explicitLibrary(given);
  let failed = false;
  if (mode !== 'link') {
    const targets = explicit ? [repo] : [];
    for (const item of explicit ? [] : await configuredLibraries()) {
      if (isLibrary(item.path)) targets.push(canonicalPath(item.path));
      else {
        output.err(`WARNING: Library ${item.name} is unavailable: ${item.path}`);
        failed = true;
      }
    }
    for (const target of targets) {
      const outcome = await syncLibrary(output, target, engine);
      // The one library given to this command is being synced by another run, which also links.
      if (outcome === 'busy' && explicit) return 0;
      if (outcome === 'failed') failed = true;
    }
  }
  let connected = false;
  const lock = await bindingsLock(engine);
  try {
    const configured = await configuredLibraries();
    connected = configured.some((item) => isLibrary(item.path) && samePath(canonicalPath(item.path), repo));
    if (mode === 'install' && explicit && !connected) {
      // A library installed by hand joins the connected ones, so the schedule needs no
      // argument and keeps syncing all of them.
      const name = await newLibraryName(repo, configured.map((item) => item.name));
      writeConfig([...configured, { name, path: repo, url: await originOf(repo) }]);
      connected = true;
      output.out(`CONNECTED: ${repo} as ${name}`);
    }
    const bindings = await Bindings.load(output, repo, explicit ? repo : '');
    if (!await bindings.apply()) {
      output.err('WARNING: Some skill links could not be applied; existing files were preserved.');
      failed = true;
    }
    if (!linkBuiltinSkills(output, engine, repo, bindings)) {
      output.err('WARNING: Some built-in skills could not be linked; existing files were preserved.');
      failed = true;
    }
  } finally { lock.release(); }
  if (failed) throw new Failure('Synchronization incomplete; existing files were preserved.');
  if (mode === 'install') await installSync(output, engine, connected ? '' : repo);
  // A sync of a library given only to this command must not narrow the schedule to it.
  else if (mode === 'sync' && connected) await repairSync(output, engine);
  return 0;
}
