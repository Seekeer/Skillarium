// Pending updates of external skills: proposal branches prepared by the server. A person
// looks at one, then accepts exactly the result shown or settles its conflict.
import fs from 'node:fs';
import path from 'node:path';
import { git, gitAnswer, gitCode, gitLines, gitPaths } from './git.ts';
import { Hosting } from './hosting.ts';
import {
  MAIN, SUPPORTED_FORMAT, assertWritable, checkSkill, gitFolder, inWorktree, libraryFormat, machineName, parseRegistry, walk,
} from './library.ts';
import { CLIENT_TRAILER, fetchOrigin, isAncestor, publicationFile, serviceCommit } from './sync.ts';
import { Failure, isFile, isObject, readText, sleep, type Output } from './system.ts';

const SHARED = `refs/remotes/origin/${MAIN}`;
const ORIGIN = 'refs/remotes/origin/';

export type Strategy = 'keep-ours' | 'take-upstream' | 'merged';
export const STRATEGIES: readonly string[] = ['keep-ours', 'take-upstream', 'merged'];

interface Proposal {
  branch: string;
  commit: string;
  trailer(key: string): string;
}

async function readProposal(output: Output, repo: string, ref: string): Promise<Proposal> {
  const commit = await git(output, repo, ['rev-parse', ref]);
  const message = await git(output, repo, ['log', '--first-parent', '--grep=^Agent-Skills-Proposal: ', '-1', '--format=%B', commit]);
  return {
    branch: ref.slice(ORIGIN.length),
    commit,
    trailer: (key) => new RegExp(`^Agent-Skills-${key}: (\\S+)`, 'm').exec(message)?.[1] ?? '',
  };
}

function proposalRefs(output: Output, repo: string, name = ''): Promise<string[]> {
  return gitLines(output, repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)',
    `${ORIGIN}agent-skills/update/${name ? `${name}/` : ''}`]);
}

async function newestProposal(output: Output, repo: string, name: string): Promise<Proposal> {
  await fetchOrigin(output, repo);
  const [ref] = await proposalRefs(output, repo, name);
  if (!ref) throw new Failure(`No pending update proposal for ${name}.`);
  return readProposal(output, repo, ref);
}

export async function showUpdates(output: Output, repo: string): Promise<void> {
  const refs = await proposalRefs(output, repo);
  if (!refs.length) output.out('No pending external updates.');
  for (const ref of refs) {
    const { commit, trailer } = await readProposal(output, repo, ref);
    output.out(`UPDATE ${trailer('Proposal')}: ${trailer('Status')}, policy ${trailer('Policy')}, `
      + `incoming ${trailer('Incoming-Revision').slice(0, 12)}, commit ${commit}`);
  }
}

export async function listUpdates(output: Output, repo: string): Promise<void> {
  try { await fetchOrigin(output, repo); } catch { output.err('WARNING: Offline: showing known proposals.'); }
  await showUpdates(output, repo);
}

export async function showLibraryStatus(output: Output, repo: string): Promise<void> {
  let assigned = 'unknown';
  try {
    const config: unknown = JSON.parse(await gitAnswer(repo, ['show', `${SHARED}:agent-skills.json`]) ?? '');
    const server = isObject(config) && isObject(config.server) ? config.server.machine : undefined;
    assigned = typeof server === 'string' ? server : 'none';
  } catch { /* no origin */ }
  output.out(`Machine: ${await machineName(repo)}; assigned server: ${assigned}`);
  const format = await libraryFormat(repo).catch(() => 'unknown');
  output.out(`Library: ${repo}; format ${format}, engine supports ${SUPPORTED_FORMAT}`);
  output.out(`Unpublished automatic commits: ${await gitAnswer(repo, ['rev-list', '--count', '@{upstream}..HEAD']) ?? 'unknown'}`);
  const publication = await publicationFile(output, repo);
  if (isFile(publication)) output.out(`Publication: ${readText(publication).trim()}`);
  await showUpdates(output, repo);
}

async function reviewFolder(output: Output, repo: string, name: string): Promise<string> {
  return path.join(await gitFolder(output, repo), 'agent-skills-review', name);
}

/** Shows what an update changes and prepares a copy outside the installation to work in. */
export async function reviewUpdate(output: Output, repo: string, name: string): Promise<void> {
  const { branch, commit, trailer } = await newestProposal(output, repo, name);
  const status = trailer('Status');
  output.out(`Proposal: ${name} (${status}), policy ${trailer('Policy')}`);
  output.out(`Incoming revision: ${trailer('Incoming-Revision')}`);
  output.out(`Proposal commit: ${commit} (branch ${branch})`);
  output.out(`Base (upstream/${name} in main), ours (skills/${name} in main) and incoming (upstream/${name} in the proposal) are Git trees:`);
  output.out(`  base: ${SHARED}:upstream/${name}  ours: ${SHARED}:skills/${name}  incoming: ${commit}:upstream/${name}`);
  output.out('--- Result compared with the current shared version ---');
  output.out(await git(output, repo, ['--no-pager', 'diff', '--stat', SHARED, commit, '--', `skills/${name}`, 'sources.json']));
  output.out(await git(output, repo, ['--no-pager', 'diff', SHARED, commit, '--', `skills/${name}`]));
  const worktree = await reviewFolder(output, repo, name);
  if (fs.existsSync(worktree) && await gitAnswer(worktree, ['rev-parse', 'HEAD']) !== commit) {
    if (await gitAnswer(worktree, ['status', '--porcelain'])) {
      throw new Failure(`Review copy with edits for an older proposal preserved: ${worktree}`);
    }
    await git(output, repo, ['worktree', 'remove', '--force', worktree]);
  }
  if (!fs.existsSync(worktree)) {
    await git(output, repo, ['worktree', 'add', '-q', '--detach', worktree, commit]);
    const materials = `${ORIGIN}agent-skills/materials/${name}/${trailer('Key')}`;
    if (status === 'conflict' && await gitCode(repo, ['rev-parse', '-q', '--verify', materials]) === 0) {
      await git(output, worktree, ['checkout', '-q', materials, '--', `skills/${name}`]);
      await git(output, worktree, ['reset', '-q']);
    }
  }
  output.out(`Review copy outside the installation: ${path.join(worktree, 'skills', name)}`);
  if (status === 'confirm') output.out(`Accept exactly this result: skillarium approve ${name} ${commit}`);
  else {
    output.out('Conflict markers (if any) are in the review copy. Resolve with one of:');
    output.out(`  skillarium resolve ${name} ${commit} keep-ours|take-upstream|merged`);
  }
}

/** The proposal a person looked at, unless it or its inputs changed since. */
async function reviewedProposal(output: Output, repo: string, name: string, commit: string): Promise<Proposal> {
  await assertWritable(repo, commit);
  const proposal = await newestProposal(output, repo, name);
  if (proposal.commit !== commit) throw new Failure('Proposal changed since review; review it again.');
  const shared = await gitAnswer(repo, ['rev-parse', '-q', '--verify', `${SHARED}:skills/${name}`]) ?? 'none';
  if (shared !== proposal.trailer('Shared-Tree')) {
    throw new Failure('Shared skill changed since the proposal; the server will prepare a new one.');
  }
  const { skills } = parseRegistry(await git(output, repo, ['show', `${SHARED}:sources.json`]));
  if ((skills[name]?.auto_update ? 'auto' : 'confirm') !== proposal.trailer('Policy')) {
    throw new Failure('Update policy changed since the proposal; the server will prepare a new one.');
  }
  return proposal;
}

/** Merges the reviewed proposal only if its inputs and result are unchanged. */
async function acceptProposal(output: Output, repo: string, name: string, proposal: Proposal, given: string, result: string): Promise<void> {
  const hosting = new Hosting(output, repo);
  const open = async () => {
    const pull = await hosting.openPull(proposal.branch);
    if (!pull) throw new Failure('The pull request of this proposal is not open.');
    return pull;
  };
  let pull = await open();
  let head = given;
  if (pull.head.sha !== head) throw new Failure('Proposal changed since review; review it again.');
  if (!await isAncestor(repo, SHARED, head)) {
    await hosting.updatePull(pull.number);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      pull = await open();
      if (pull.head.sha !== head) break;
      await sleep(1000);
    }
    await git(output, repo, ['-c', 'credential.interactive=false', 'fetch', '-q', 'origin', proposal.branch]);
    head = pull.head.sha;
    const tree = (folder: string) => gitAnswer(repo, ['rev-parse', '-q', '--verify', `${head}:${folder}/${name}`]);
    if (await tree('skills') !== result || await tree('upstream') !== proposal.trailer('Incoming-Tree')) {
      throw new Failure('Updated proposal differs from the reviewed result; review it again.');
    }
  }
  await hosting.scheduleMerge(pull.number, head);
  output.out(`ACCEPTED: ${name} pull request #${pull.number} at ${head}`);
}

export async function approveUpdate(output: Output, repo: string, name: string, commit: string): Promise<void> {
  const proposal = await reviewedProposal(output, repo, name, commit);
  if (proposal.trailer('Status') !== 'confirm') {
    throw new Failure('Conflicts need skillarium resolve with keep-ours, take-upstream or merged.');
  }
  await acceptProposal(output, repo, name, proposal, commit, proposal.trailer('Result-Tree'));
}

/** Tree of the merged result a person left in the review copy. */
async function mergedTree(output: Output, worktree: string, name: string, commit: string): Promise<string> {
  if (!fs.existsSync(worktree) || await gitAnswer(worktree, ['rev-parse', 'HEAD']) !== commit) {
    throw new Failure(`Run skillarium review ${name} and edit ${path.join(worktree, 'skills', name)} first.`);
  }
  for (const { full, entry } of walk(path.join(worktree, 'skills', name))) {
    if (entry.isFile() && /^(<<<<<<<|>>>>>>>)( |\r?$)/m.test(fs.readFileSync(full, 'latin1'))) {
      throw new Failure('Conflict markers remain in the merged result; nothing published.');
    }
  }
  await checkSkill(output, worktree, name);
  await git(output, worktree, ['add', '-A', '--', `skills/${name}`]);
  return git(output, worktree, ['write-tree', `--prefix=skills/${name}/`]);
}

export async function resolveUpdate(output: Output, repo: string, name: string, commit: string, strategy: string): Promise<void> {
  if (!STRATEGIES.includes(strategy)) throw new Failure('The strategy is keep-ours, take-upstream or merged.');
  const proposal = await reviewedProposal(output, repo, name, commit);
  const worktree = await reviewFolder(output, repo, name);
  const target = strategy === 'merged' ? await mergedTree(output, worktree, name, commit)
    : proposal.trailer(strategy === 'keep-ours' ? 'Shared-Tree' : 'Incoming-Tree');
  let head = commit;
  if (await gitAnswer(repo, ['rev-parse', '-q', '--verify', `${commit}:skills/${name}`]) !== target) {
    // A commit of the content only, on top of the server's proposal: pins stay server-authored.
    head = await inWorktree(output, repo, 'client-resolve', commit, async (temporary) => {
      await git(output, temporary, ['rm', '-rq', '--', `skills/${name}`]);
      await git(output, temporary, ['read-tree', `--prefix=skills/${name}/`, '-u', target]);
      await serviceCommit(output, temporary, ['commit', '-q', '-m', `Resolve ${name} update: ${strategy}\n\n${CLIENT_TRAILER}`]);
      return git(output, temporary, ['rev-parse', 'HEAD']);
    });
    try {
      await git(output, repo, ['-c', 'credential.interactive=false', 'push', '-q', 'origin', `${head}:refs/heads/${proposal.branch}`]);
    } catch { throw new Failure('Proposal push failed; resolution not published.'); }
    if (strategy === 'merged') await git(output, worktree, ['update-ref', 'HEAD', head, commit]);
  }
  await acceptProposal(output, repo, name, proposal, head, target);
  if (strategy === 'merged') await git(output, repo, ['worktree', 'remove', '--force', worktree]);
}

/** Paths Git left unmerged in a worktree. */
export const unmergedPaths = (output: Output, worktree: string): Promise<string[]> => (
  gitPaths(output, worktree, ['diff', '--name-only', '-z', '--diff-filter=U']));
