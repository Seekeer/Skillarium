// Synchronization of one library: local edits of skills are committed under the service
// identity, merged with the shared branch in a disposable worktree and published through a
// proposal branch and a pull request. The main branch is never pushed; rebase, reset and
// force-push are never used.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitCode, gitLines, gitPaths } from './git.ts';
import { Hosting } from './hosting.ts';
import {
  assertFormat, assertWritable, checkSkill, cloneId, gitFolder, gitPath, inWorktree, machineName, parseRegistry, readRegistry,
  serviceIdentity, skillFolder, treeHash,
} from './library.ts';
import { createLink, globalLinks, linkInfo, linkState, replaceLink } from './links.ts';
import {
  Failure, cacheDir, isFile, isFolder, messageOf, randomId, readText, rename, samePath, silent, timestamp, type Output,
} from './system.ts';

export const CLIENT_TRAILER = 'Agent-Skills-Client: 1';
const QUIET = ['-c', 'credential.interactive=false'];

export async function fetchOrigin(output: Output, repo: string): Promise<void> {
  await git(output, repo, [...QUIET, 'fetch', '-q', '--prune', 'origin']);
}

export async function serviceCommit(output: Output, repo: string, args: string[]): Promise<void> {
  await git(output, repo, args, { env: await serviceIdentity(repo) });
}

// --- Links of the global folders -----------------------------------------------------

/** A folder of the cache the first clients linked to: versions/<name>/<sha256>. */
function legacyVersion(name: string, target: string | null): string | null {
  if (target === null || !samePath(path.dirname(target), path.join(cacheDir(), 'versions', name))) return null;
  const hash = path.basename(target);
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

/** Links a skill of a library into the global folders; anything foreign there is kept. */
export async function linkSkill(output: Output, repo: string, name: string): Promise<void> {
  await checkSkill(output, repo, name);
  const target = skillFolder(repo, name);
  let failed = false;
  for (const link of globalLinks(name)) {
    try {
      const state = linkState(link, target);
      if (state === 'linked') continue;
      if (state === 'missing') createLink(link, target);
      else {
        const old = linkInfo(link)?.target ?? null;
        const hash = legacyVersion(name, old);
        if (old === null || hash === null) throw new Failure(`CONFLICT (kept): ${link}`);
        const actual = treeHash(old);
        if (actual !== hash && actual !== treeHash(target)) throw new Failure(`Legacy edits preserved: ${link}`);
        replaceLink(link, target, old);
      }
      output.out(`LINKED: ${link}`);
    } catch (error) {
      output.err(`WARNING: ${messageOf(error)}`);
      failed = true;
    }
  }
  if (failed) throw new Failure(`Link installation incomplete: ${name}`);
}

/** Edits made in the old cache are imported into the library; the cache itself stays. */
async function migrateLegacyLinks(output: Output, repo: string): Promise<void> {
  for (const [name, entry] of Object.entries(readRegistry(repo).skills)) {
    const folder = skillFolder(repo, name);
    if (!fs.existsSync(folder)) continue;
    await checkSkill(output, repo, name);
    for (const link of globalLinks(name)) {
      const old = linkInfo(link)?.target ?? null;
      const baseline = legacyVersion(name, old);
      if (old === null || baseline === null) continue;
      const actual = treeHash(old);
      if (actual === baseline) continue;
      if (!isFile(path.join(old, 'SKILL.md'))) throw new Failure(`Legacy deletion preserved: ${name}`);
      const expected = entry.customization?.content_sha256 ?? entry.content_sha256;
      const current = treeHash(folder);
      if (current !== actual) {
        if (expected !== baseline || current !== baseline) {
          throw new Failure(`CONFLICT: legacy edits differ from catalog; preserved: ${old}`);
        }
        const staged = path.join(await gitFolder(output, repo), `legacy-${randomId(8)}`);
        try {
          fs.cpSync(old, staged, { recursive: true });
          if (treeHash(staged) !== actual || treeHash(old) !== actual) throw new Failure('Legacy skill changed during migration.');
          fs.rmSync(folder, { recursive: true, force: true });
          rename(staged, folder);
        } finally {
          fs.rmSync(staged, { recursive: true, force: true });
        }
      }
      await linkSkill(output, repo, name);
    }
  }
}

// --- Commits ---------------------------------------------------------------------------

export function hasExcludeLine(file: string, line: string): boolean {
  return fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').some((item) => item.replace(/\r$/, '') === line);
}

/** Adds a line to an exclude file of Git; false when it was there already. */
export function addExcludeLine(file: string, line: string): boolean {
  if (hasExcludeLine(file, line)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
  return true;
}

/**
 * Agents run the scripts of a skill through its link, and Python leaves its cache next to
 * them: this clone ignores it, so it never reaches the library and the other machines.
 */
async function hideGeneratedFiles(output: Output, repo: string): Promise<void> {
  const file = await gitPath(output, repo, 'info/exclude');
  for (const line of ['__pycache__/', '*.pyc']) addExcludeLine(file, line);
}

export async function assertNothingStaged(output: Output, repo: string, message: string): Promise<void> {
  if (await git(output, repo, ['diff', '--cached', '--name-only'])) throw new Failure(message);
}

/** Any valid edit of a skill folder, including a new own skill, is committed for publication. */
export async function commitLocalChanges(output: Output, repo: string): Promise<void> {
  readRegistry(repo);
  await hideGeneratedFiles(output, repo);
  // A manually staged change belongs to the user, not to this automatic commit.
  await assertNothingStaged(output, repo, 'Staged changes preserved.');
  const rows = await gitPaths(output, repo, ['-c', 'status.renames=false', 'status', '--porcelain', '--untracked-files=all', '-z']);
  const paths = rows.map((row) => row.slice(3));
  const checked = new Set<string>();
  for (const item of paths) {
    const name = /^skills\/([^/]+)\//.exec(item)?.[1];
    if (name === undefined) throw new Failure(`Unrelated local changes preserved: ${item}`);
    if (!checked.has(name)) await checkSkill(output, repo, name);
    checked.add(name);
  }
  if (!paths.length) return;
  // Through a file: many paths do not fit on a command line of Windows.
  await git(output, repo, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
    input: paths.map((item) => `:(literal)${item}`).join('\0'),
  });
  await serviceCommit(output, repo, ['commit', '-q', '-m', `Share local skill edits\n\n${CLIENT_TRAILER}`]);
}

export async function assertAutomaticCommits(output: Output, repo: string): Promise<void> {
  for (const revision of await gitLines(output, repo, ['rev-list', '@{upstream}..HEAD'])) {
    const message = await git(output, repo, ['show', '-s', '--format=%B', revision]);
    if (!message.split(/\r?\n/).includes(CLIENT_TRAILER)) throw new Failure('Unpublished manual commits preserved.');
  }
}

export async function isAncestor(repo: string, older: string, newer: string): Promise<boolean> {
  return await gitCode(repo, ['merge-base', '--is-ancestor', older, newer]) === 0;
}

export async function fastForward(output: Output, repo: string, revision: string): Promise<void> {
  await git(output, repo, ['merge', '-q', '--ff-only', '--no-overwrite-ignore', revision]);
}

/** Merges in a disposable worktree, so conflicts never enter installed skills. */
async function reconcile(output: Output, repo: string): Promise<void> {
  if (await isAncestor(repo, '@{upstream}', 'HEAD')) return;
  if (await isAncestor(repo, 'HEAD', '@{upstream}')) {
    await fastForward(output, repo, '@{upstream}');
    return;
  }
  await inWorktree(output, repo, 'client-merge', 'HEAD', async (worktree, hooks) => {
    const upstream = await git(output, repo, ['rev-parse', '@{upstream}']);
    try {
      await serviceCommit(output, worktree, ['-c', hooks, 'merge', '-q', '--no-ff', '--no-edit',
        '-m', `Reconcile shared skill edits\n\n${CLIENT_TRAILER}`, upstream]);
    } catch {
      throw new Failure('CONFLICT: local commit preserved; installed files unchanged. Resolve Git history manually.');
    }
    await fastForward(output, repo, await git(output, worktree, ['rev-parse', 'HEAD']));
  });
}

// --- Publication -------------------------------------------------------------------------

export async function publicationFile(output: Output, repo: string): Promise<string> {
  return path.join(await gitFolder(output, repo), 'agent-skills-publication');
}

async function setPublicationState(output: Output, repo: string, text: string): Promise<void> {
  fs.writeFileSync(await publicationFile(output, repo), `${timestamp()} ${text}\n`);
}

/**
 * Pushes local automatic commits to this clone's proposal branch and makes sure exactly
 * one pull request with automatic merge exists for it.
 */
export async function publishProposal(output: Output, repo: string): Promise<void> {
  await assertWritable(repo);
  const head = await git(output, repo, ['rev-parse', 'HEAD']);
  const machine = await machineName(repo);
  const branch = `agent-skills/sync/${machine}-${await cloneId(output, repo)}`;
  try {
    await git(output, repo, [...QUIET, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
  } catch {
    await setPublicationState(output, repo, `pending: push of ${branch} failed; local commits preserved`);
    throw new Failure('Proposal branch push failed; local commits preserved for retry.');
  }
  try {
    const hosting = new Hosting(output, repo);
    const pull = await hosting.ensurePull(branch, `Skill edits from ${machine}`,
      'Automatic publication of client skill edits; the hosting runs the technical checks.');
    await hosting.scheduleMerge(pull.number, head);
    await setPublicationState(output, repo, `pending: pull request #${pull.number} ${pull.html_url ?? ''} head ${head}`);
    output.out(`PUBLISHED: pull request #${pull.number} scheduled for automatic merge`);
  } catch (error) {
    await setPublicationState(output, repo, `pending: ${messageOf(error)}`);
    throw error;
  }
}

export async function syncRepository(output: Output, repo: string): Promise<void> {
  if (!(await gitLines(output, repo, ['remote'])).includes('origin')) {
    output.err('WARNING: No origin; linking local catalog only.');
    return;
  }
  await git(output, repo, ['symbolic-ref', '-q', 'HEAD']);
  await git(output, repo, ['rev-parse', '--verify', '-q', '@{upstream}']);
  // A library migrated past this engine is used as is: no commits, merges or publications.
  await assertWritable(repo);
  await assertAutomaticCommits(output, repo);
  await migrateLegacyLinks(output, repo);
  await commitLocalChanges(output, repo);
  for (let attempt = 1; ; attempt += 1) {
    await fetchOrigin(output, repo);
    await assertFormat(repo, '@{upstream}');
    await assertAutomaticCommits(output, repo);
    await reconcile(output, repo);
    await migrateLegacyLinks(output, repo);
    await commitLocalChanges(output, repo);
    if (!(await gitLines(output, repo, ['rev-list', '@{upstream}..HEAD'])).length) {
      await setPublicationState(output, repo, 'current');
      return;
    }
    try {
      await publishProposal(output, repo);
      return;
    } catch (error) {
      output.err(`WARNING: ${messageOf(error)}`);
      if (attempt === 2) throw new Failure('Publication pending; local commits preserved for the next synchronization.');
    }
  }
}

// --- Update policy -------------------------------------------------------------------------

export type Policy = 'auto' | 'confirm';

/** Changes one line of sources.json and nothing else; the file keeps its line endings. */
export function switchPolicy(text: string, name: string, automatic: boolean): string {
  const lines = text.split('\n');
  const plain = lines.map((line) => line.replace(/\r$/, ''));
  const start = plain.indexOf(`    ${JSON.stringify(name)}: {`);
  const end = start < 0 ? -1 : plain.findIndex((line, index) => index > start && /^ {4}\},?$/.test(line));
  const at = plain.findIndex((line, index) => index > start && index < end && /^ {6}"auto_update": (true|false),?$/.test(line));
  if (start < 0 || at < 0) throw new Failure('sources.json has an unexpected layout; change the policy on the server.');
  lines[at] = lines[at]!.replace(/true|false/, String(automatic));
  const changed = lines.join('\n');
  const before = parseRegistry(text);
  const after = parseRegistry(changed);
  if (after.skills[name]?.auto_update !== automatic) throw new Failure('Policy change failed; nothing changed.');
  after.skills[name].auto_update = before.skills[name]!.auto_update;
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    throw new Failure('Policy change would touch more than auto_update; nothing changed.');
  }
  return changed;
}

/**
 * The update policy of an external skill (auto: compatible updates are taken by the
 * server; confirm: each waits for a person). Any machine may switch it both ways: the
 * PR rule accepts a change of auto_update alone.
 */
export async function setUpdatePolicy(output: Output, repo: string, name: string, policy: string): Promise<void> {
  if (policy !== 'auto' && policy !== 'confirm') throw new Failure('The policy is auto or confirm.');
  await syncRepository(output, repo);
  // Checked here too: without origin the synchronization above returns before its own checks.
  await assertWritable(repo);
  await assertNothingStaged(output, repo, 'Staged changes preserved; nothing changed.');
  if (await git(output, repo, ['status', '--porcelain', '--', 'sources.json'])) {
    throw new Failure('Local changes of sources.json preserved; nothing changed.');
  }
  const file = path.join(repo, 'sources.json');
  const text = readText(file);
  const { skills } = parseRegistry(text);
  const entry = Object.hasOwn(skills, name) ? skills[name] : undefined;
  if (!entry) throw new Failure(`No skill ${name} in the library.`);
  if (entry.source.kind === 'local') throw new Failure(`${name} has no external source and no update policy.`);
  const automatic = policy === 'auto';
  if (Boolean(entry.auto_update) === automatic) {
    output.out(`${name}: update policy already ${policy}`);
    return;
  }
  fs.writeFileSync(file, switchPolicy(text, name, automatic));
  await git(output, repo, ['add', '--', 'sources.json']);
  await serviceCommit(output, repo, ['commit', '-q', '-m', `Set ${name} update policy to ${policy}\n\n${CLIENT_TRAILER}`, '--', 'sources.json']);
  output.out(`${name}: update policy ${policy}; publishing`);
  await syncRepository(output, repo);
}

// --- Result of the last synchronization -------------------------------------------------------

export interface SyncStatus {
  time: string;
  ok: boolean;
  error: string | null;
}

async function syncStatusFile(repo: string): Promise<string | null> {
  // Not through Git where possible: the failure to record may be its refusal to read the clone.
  const folder = path.join(repo, '.git');
  if (isFolder(folder)) return path.join(folder, 'agent-skills-sync-status.json');
  try {
    return path.join(await gitFolder(silent, repo), 'agent-skills-sync-status.json');
  } catch { return null; }
}

export async function writeSyncStatus(output: Output, repo: string, error: string | null): Promise<void> {
  const file = await syncStatusFile(repo);
  if (!file) return;
  const status: SyncStatus = { time: timestamp(), ok: error === null, error };
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(status));
    rename(temporary, file);
  } catch (failure) {
    fs.rmSync(temporary, { force: true });
    output.err(`WARNING: Synchronization status not saved: ${messageOf(failure)}`);
  }
}

export async function readSyncStatus(repo: string): Promise<SyncStatus | null> {
  const file = await syncStatusFile(repo);
  if (!file || !isFile(file)) return null;
  try {
    const value: unknown = JSON.parse(readText(file));
    return typeof value === 'object' && value !== null ? value as SyncStatus : null;
  } catch { return null; }
}
