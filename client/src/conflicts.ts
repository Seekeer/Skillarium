// A stopped synchronization: parallel edits of the same lines, shown side by side and
// settled by a person in the app ("Проекты").
import fs from 'node:fs';
import path from 'node:path';
import type { Bindings } from './bindings.ts';
import { git, gitAnswer, gitBytes, gitCode, gitLines, tryGit } from './git.ts';
import { assertWritable, checkSkillText, inWorktree, serviceIdentity } from './library.ts';
import { unmergedPaths } from './proposals.ts';
import { CLIENT_TRAILER, assertAutomaticCommits, commitLocalChanges, fastForward, isAncestor, publishProposal } from './sync.ts';
import { Failure, compareText, isFile, isObject, messageOf, readText, type Output } from './system.ts';

/** The conflict is not the one that was shown; nothing was merged. */
export const CHANGED = 5;

/** One version of a conflicting file; id is its Git object. */
export interface ConflictSide {
  id: string;
  binary: boolean;
  text: string | null;
}

export interface ConflictFile {
  path: string;
  skill: string;
  /** Null: the file is deleted on that side. */
  mine: ConflictSide | null;
  library: ConflictSide | null;
}

export interface ConflictReport {
  state: 'ok' | 'conflict';
  upstream: string | null;
  files: ConflictFile[];
}

/** mine and library are the ids that were shown; the text belongs to take: 'edited'. */
export interface ConflictChoice {
  path: string;
  take: 'mine' | 'library' | 'edited';
  mine: string | null;
  library: string | null;
  text?: string;
}

export interface ConflictResolution {
  upstream: string;
  files: ConflictChoice[];
}

function side(bytes: Buffer, id: string): ConflictSide {
  let text: string | null = null;
  if (!bytes.includes(0)) try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { /* not text */ }
  return { id, binary: text === null, text };
}

const objectId = (repo: string, revision: string, file: string): Promise<string | null> => (
  gitAnswer(repo, ['rev-parse', '--verify', '--quiet', `${revision}:${file}`]));

const blob = (output: Output, repo: string, id: string): Promise<Buffer> => gitBytes(output, repo, ['cat-file', 'blob', id]);

/** The local and shared heads when each has commits the other lacks. */
async function divergedRevisions(output: Output, repo: string): Promise<{ head: string; upstream: string } | null> {
  if (!(await gitLines(output, repo, ['remote'])).includes('origin')) return null;
  if (await gitCode(repo, ['symbolic-ref', '-q', 'HEAD']) !== 0) return null;
  const upstream = await gitAnswer(repo, ['rev-parse', '--verify', '--quiet', '@{upstream}']);
  if (!upstream) return null;
  const head = await git(output, repo, ['rev-parse', 'HEAD']);
  if (await isAncestor(repo, upstream, head) || await isAncestor(repo, head, upstream)) return null;
  return { head, upstream };
}

/** Repeats the merge of the synchronization in a disposable worktree. */
function trialMerge<T>(
  output: Output, repo: string, head: string, upstream: string,
  step: (paths: string[], worktree: string, hooks: string) => Promise<T>,
): Promise<T> {
  return inWorktree(output, repo, 'client-merge', head, async (worktree, hooks) => {
    // The user may have no Git identity; nothing of this merge is kept under this one.
    const merged = await tryGit(worktree, ['-c', 'user.name=agent-skills', '-c', 'user.email=agent-skills@localhost',
      '-c', hooks, 'merge', '--quiet', '--no-commit', '--no-ff', upstream]);
    const paths = await unmergedPaths(output, worktree);
    if (merged.code !== 0 && !paths.length) throw new Failure('Trial merge failed without conflicts.');
    return step(paths, worktree, hooks);
  });
}

export async function showConflicts(output: Output, repo: string): Promise<number> {
  const revisions = await divergedRevisions(output, repo);
  const files: ConflictFile[] = [];
  const paths = revisions ? await trialMerge(output, repo, revisions.head, revisions.upstream, async (found) => found) : [];
  for (const file of paths) {
    const skill = /^skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\//.exec(file)?.[1];
    if (!skill) throw new Failure(`Conflict outside skills/ needs manual Git resolution: ${file}`);
    // The local side is the working tree: the next synchronization commits it first.
    const local = path.join(repo, file);
    let mine: ConflictSide | null = null;
    if (isFile(local)) mine = side(fs.readFileSync(local), await git(output, repo, ['hash-object', '--no-filters', '--', file]));
    const id = await objectId(repo, revisions!.upstream, file);
    files.push({ path: file, skill, mine, library: id ? side(await blob(output, repo, id), id) : null });
  }
  const report: ConflictReport = { state: files.length ? 'conflict' : 'ok', upstream: revisions?.upstream ?? null, files };
  output.json(report);
  return 0;
}

export function readResolution(file: string): ConflictResolution {
  let request: unknown;
  try { request = JSON.parse(readText(file)); } catch { request = null; }
  if (!isObject(request) || typeof request.upstream !== 'string' || !Array.isArray(request.files) || !request.files.every(isObject)) {
    throw new Failure('Invalid resolution request.');
  }
  return request as unknown as ConflictResolution;
}

/** The merge is published like any client edit, through the proposal pull request. */
export async function resolveConflicts(output: Output, repo: string, request: ConflictResolution, bindings: Bindings): Promise<number> {
  await assertWritable(repo);
  await assertAutomaticCommits(output, repo);
  await commitLocalChanges(output, repo);
  const revisions = await divergedRevisions(output, repo);
  if (!revisions || revisions.upstream !== request.upstream) {
    output.err('WARNING: The library changed; review the conflict again.');
    return CHANGED;
  }
  const choices = new Map(request.files.map((item) => [item.path, item]));
  const merged = await trialMerge(output, repo, revisions.head, revisions.upstream, async (paths, worktree, hooks) => {
    if ([...paths].sort(compareText).join('\n') !== [...choices.keys()].sort(compareText).join('\n')) return null;
    for (const file of paths) {
      const choice = choices.get(file)!;
      const mine = await objectId(repo, revisions.head, file);
      const library = await objectId(repo, revisions.upstream, file);
      if ((choice.mine || null) !== mine || (choice.library || null) !== library) return null;
      let bytes: Buffer | null = null;
      if (choice.take === 'edited') {
        if (typeof choice.text !== 'string') throw new Failure(`No edited text: ${file}`);
        bytes = Buffer.from(choice.text, 'utf8');
      } else if (choice.take === 'mine' || choice.take === 'library') {
        const id = choice.take === 'mine' ? mine : library;
        bytes = id ? await blob(output, repo, id) : null;
      } else throw new Failure(`Unknown choice for ${file}.`);
      const target = path.join(worktree, file);
      if (bytes) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
        // A hand-edited result must still be a valid skill; nothing is merged otherwise.
        const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(file)?.[1];
        if (skill) checkSkillText(skill, bytes.toString('utf8'));
      } else fs.rmSync(target, { force: true });
      await git(output, worktree, ['add', '-A', '--', `:(literal)${file}`]);
    }
    if ((await unmergedPaths(output, worktree)).length) throw new Failure('Unresolved files remain; nothing merged.');
    await git(output, worktree, ['-c', hooks, 'commit', '-q', '--no-edit', '-m', `Resolve shared skill edits\n\n${CLIENT_TRAILER}`],
      { env: await serviceIdentity(repo) });
    return git(output, worktree, ['rev-parse', 'HEAD']);
  });
  if (!merged) {
    output.err('WARNING: The conflict changed; review it again.');
    return CHANGED;
  }
  await fastForward(output, repo, merged);
  let published = true;
  try { await publishProposal(output, repo); } catch (error) {
    published = false;
    output.err(`WARNING: ${messageOf(error)} The next synchronization retries it.`);
  }
  if (!await bindings.apply()) output.err('WARNING: Some skill links need attention; see status.');
  output.json({ resolved: true, published });
  return 0;
}
