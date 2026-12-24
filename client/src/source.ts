// A link to a skill as people copy it from a browser, turned into a registry source.
//
// Understood: a repository (https://host/owner/repo[.git], also file:// in tests), the web
// view of a folder or of its SKILL.md on GitHub (tree/blob), GitLab (-/tree, -/blob) and
// Gitea/Forgejo (src/branch, src/tag), raw.githubusercontent.com, and any other HTTPS
// address of a single SKILL.md file. The same rules as server/links.py.
import { reasonOf, tryGit } from './git.ts';
import { Failure } from './system.ts';

export type Source = { kind: 'git'; url: string; path: string; ref: string } | { kind: 'url'; url: string };

export interface RemoteRefs {
  names: Set<string>;
  /** Branch HEAD points to. */
  head: string | null;
}

/** Path segments that start the ref part of a web view, by hosting. */
const VIEWS = [['tree'], ['blob'], ['-', 'tree'], ['-', 'blob'], ['src', 'branch'], ['src', 'tag'], ['src', 'commit']];

export async function remoteRefs(url: string): Promise<RemoteRefs> {
  const result = await tryGit(null, ['ls-remote', '--symref', url]);
  if (result.code !== 0) throw new Failure(`Репозиторий ${url} недоступен: ${reasonOf(result)}`);
  const refs: RemoteRefs = { names: new Set(), head: null };
  for (const line of result.stdout.toString('utf8').split('\n')) {
    const [value = '', name = ''] = line.trim().split('\t');
    if (value.startsWith('ref: ')) {
      if (name === 'HEAD') refs.head = value.slice('ref: '.length);
    } else if (/^refs\/(heads|tags)\//.test(name) && !name.endsWith('^{}')) refs.names.add(name);
  }
  return refs;
}

/** The longest leading segments that name a branch or tag; the rest is the folder. */
function splitRef(rest: string[], marker: string, names: Set<string>): { ref: string; folder: string[] } {
  if (marker === 'src/commit') {
    throw new Failure('Это ссылка на коммит. Дайте ссылку на ветку или тег: по ним скилл получает обновления.');
  }
  const kinds = marker === 'src/branch' ? ['refs/heads/'] : marker === 'src/tag' ? ['refs/tags/'] : ['refs/heads/', 'refs/tags/'];
  for (let count = rest.length; count > 0; count -= 1) {
    const ref = kinds.map((kind) => kind + rest.slice(0, count).join('/')).find((item) => names.has(item));
    if (ref) return { ref, folder: rest.slice(count) };
  }
  throw new Failure('Ветка или тег из ссылки в репозитории не найдены.');
}

function decode(part: string): string {
  try { return decodeURIComponent(part); } catch { return part; }
}

export async function parseLink(link: string, refsOf: (url: string) => Promise<RemoteRefs> = remoteRefs): Promise<Source> {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(link.trim());
  const [plain = '', written = '', host = '', location = ''] = match ?? [];
  const scheme = written.toLowerCase();
  if (!['https', 'http', 'file'].includes(scheme) || (scheme !== 'file' && !host)) {
    throw new Failure('Нужна ссылка https://… на репозиторий, папку скилла или его SKILL.md.');
  }
  if (scheme === 'http') throw new Failure('Ссылка должна быть https://.');
  if (scheme === 'file') {
    const url = plain.replace(/\/+$/, '');
    return { kind: 'git', url, path: '.', ref: (await refsOf(url)).head ?? 'refs/heads/main' };
  }
  const repository = (parts: string[]): string => `https://${host}/${parts.join('/').replace(/\.git$/, '')}.git`;
  const parts = location.split('/').filter(Boolean).map(decode);
  let url: string;
  let rest: string[];
  let marker: string;
  if (host === 'raw.githubusercontent.com' && parts.length >= 4) {
    url = `https://github.com/${parts[0]}/${parts[1]}.git`;
    rest = parts.slice(2);
    marker = 'blob';
    if (rest[0] === 'refs' && (rest[1] === 'heads' || rest[1] === 'tags')) rest = rest.slice(2);
  } else {
    const views = parts.flatMap((_, index) => (index < 2 ? [] : VIEWS
      .filter((view) => view.every((segment, offset) => parts[index + offset] === segment))
      .map((view) => ({ index, view }))));
    const [found] = views;
    if (!found) {
      if (parts.length >= 2 && parts.at(-1)!.toLowerCase().endsWith('.md')) return { kind: 'url', url: plain };
      if (parts.length < 2) throw new Failure('В ссылке нет владельца и репозитория.');
      url = repository(parts);
      const { head } = await refsOf(url);
      if (!head) throw new Failure('Не удалось определить основную ветку репозитория; дайте ссылку на ветку.');
      return { kind: 'git', url, path: '.', ref: head };
    }
    url = repository(parts.slice(0, found.index));
    rest = parts.slice(found.index + found.view.length);
    marker = found.view.join('/');
  }
  if (!rest.length) throw new Failure('В ссылке нет ветки или тега.');
  let { ref, folder } = splitRef(rest, marker, (await refsOf(url)).names);
  const last = folder.at(-1);
  if (last !== undefined && (marker.endsWith('blob') || last.toLowerCase() === 'skill.md')) {
    if (last.toLowerCase() !== 'skill.md') throw new Failure('Ссылка ведёт на файл. Дайте ссылку на папку скилла или на его SKILL.md.');
    folder = folder.slice(0, -1);
  }
  const where = folder.join('/') || '.';
  if (folder.includes('..') || folder.includes('.') || /[\\:]/.test(where)) throw new Failure('Недопустимый путь в ссылке.');
  return { kind: 'git', url, path: where, ref };
}
