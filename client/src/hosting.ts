// Pull requests of a library through the Gitea API. Credentials come from the Git
// credential helper; messages never include them.
import { git, gitAnswer, tryGit } from './git.ts';
import { NetworkFailure, request } from './http.ts';
import { MAIN } from './library.ts';
import { Failure, isObject, type Output } from './system.ts';

export interface Pull {
  number: number;
  merged?: boolean;
  html_url?: string;
  head: { ref: string; sha: string };
  base: { ref: string };
}

interface Answer {
  status: number;
  data: unknown;
}

const OK = [200, 201, 204];

/** Authorization headers of one run by scheme and host: libraries may live on different hosts. */
const authorizations = new Map<string, string>();

/** After Git was given another token. */
export function forgetCredentials(): void {
  authorizations.clear();
}

export async function apiBase(output: Output, repo: string): Promise<string> {
  const configured = await gitAnswer(repo, ['config', '--get', 'agent-skills.api']);
  if (configured) return configured.replace(/\/+$/, '');
  const url = await git(output, repo, ['remote', 'get-url', 'origin']);
  const web = /^(https?):\/\/(?:[^@/]*@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(url);
  if (web) return `${web[1]}://${web[2]}/api/v1/repos/${web[3]}`;
  const ssh = /^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(url);
  if (ssh) return `https://${ssh[1]}/api/v1/repos/${ssh[2]}`;
  throw new Failure('Cannot derive hosting API; set git config agent-skills.api');
}

/** User and password Git has for a host, or null. env: for callers that must not reach a password prompt. */
export async function storedCredential(
  repo: string | null, scheme: string, host: string, env: Record<string, string> = {},
): Promise<{ username: string; password: string } | null> {
  const input = `protocol=${scheme}\nhost=${host}\n\n`;
  const result = await tryGit(repo, ['-c', 'credential.interactive=false', 'credential', 'fill'], { input, env });
  if (result.code !== 0) return null;
  const values = new Map(result.stdout.toString('utf8').split(/\r?\n/).map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)] as const;
  }));
  const password = values.get('password');
  return password ? { username: values.get('username') ?? '', password } : null;
}

export class Hosting {
  readonly output: Output;
  readonly repo: string;
  #base = '';

  constructor(output: Output, repo: string) {
    this.output = output;
    this.repo = repo;
  }

  async call(method: string, path: string, body?: unknown): Promise<Answer> {
    this.#base ||= await apiBase(this.output, this.repo);
    const { origin, protocol, host } = new URL(this.#base);
    let authorization = authorizations.get(origin);
    if (!authorization) {
      const pair = await storedCredential(this.repo, protocol.slice(0, -1), host);
      if (!pair) throw new Failure('Hosting credentials are unavailable; publication pending.');
      authorization = `Basic ${Buffer.from(`${pair.username}:${pair.password}`).toString('base64')}`;
      authorizations.set(origin, authorization);
    }
    const headers: Record<string, string> = { Accept: 'application/json', Authorization: authorization };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await request({ method, url: this.#base + path, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      .catch((error: unknown) => {
        throw error instanceof NetworkFailure ? new Failure('Hosting unavailable; publication pending.') : error;
      });
    if (response.status === 401 || response.status === 403) {
      // The app keeps running: a token replaced meanwhile must be read again.
      authorizations.delete(origin);
      throw new Failure(`Hosting rejected access (${response.status}); publication pending.`);
    }
    let data: unknown = null;
    try { data = JSON.parse(response.body.toString('utf8')); } catch { /* an empty answer */ }
    return { status: response.status, data };
  }

  async openPull(branch: string): Promise<Pull | null> {
    for (let page = 1; ; page += 1) {
      const { status, data } = await this.call('GET', `/pulls?state=open&limit=50&page=${page}`);
      if (status !== 200) throw new Failure(`Cannot list pull requests (${status}).`);
      const items = Array.isArray(data) ? data as Pull[] : [];
      const found = items.find((item) => item.head?.ref === branch && item.base?.ref === MAIN);
      if (found) return found;
      if (items.length < 50) return null;
    }
  }

  /** Exactly one pull request for a pushed branch. */
  async ensurePull(branch: string, title: string, body: string): Promise<Pull> {
    const open = await this.openPull(branch);
    if (open) return open;
    const created = await this.call('POST', '/pulls', { head: branch, base: MAIN, title, body });
    if (created.status === 200 || created.status === 201) return created.data as Pull;
    // The request may have succeeded although the response was lost.
    const pull = await this.openPull(branch);
    if (!pull) throw new Failure('Pull request not created; retry later.');
    return pull;
  }

  /** Merge when the checks succeed, only for this exact head commit. */
  async scheduleMerge(number: number, head: string): Promise<void> {
    const body = { Do: 'merge', merge_when_checks_succeed: true, head_commit_id: head, delete_branch_after_merge: true };
    const path = `/pulls/${number}/merge`;
    let answer = await this.call('POST', path, body);
    if (answer.status === 409 && isObject(answer.data) && /schedul/i.test(String(answer.data.message))) {
      // Renew an earlier schedule for the current head.
      await this.call('DELETE', path);
      answer = await this.call('POST', path, body);
    }
    if (OK.includes(answer.status)) return;
    const { data } = await this.call('GET', `/pulls/${number}`);
    if (isObject(data) && data.merged) return;
    throw new Failure(`Automatic merge was not accepted for pull request #${number} (${answer.status}).`);
  }

  async updatePull(number: number): Promise<void> {
    const { status } = await this.call('POST', `/pulls/${number}/update?style=merge`);
    if (!OK.includes(status)) throw new Failure(`Cannot update the proposal (${status}); wait for the server.`);
  }
}
