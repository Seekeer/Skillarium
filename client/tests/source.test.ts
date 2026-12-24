// Links copied from a browser become registry sources; the network is replaced by a ref list.
// The same cases as tests/test_links.py for the server.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLink } from '../src/source.ts';

const names = new Set(['refs/heads/main', 'refs/heads/release/2.x', 'refs/tags/v1.0']);
const parse = (link: string, head: string | null = 'refs/heads/main') => parseLink(link, async () => ({ names, head }));

test('GitHub folder and skill file', async () => {
  const expected = { kind: 'git', url: 'https://github.com/o/r.git', path: 'skills/pdf', ref: 'refs/heads/main' };
  for (const link of [
    'https://github.com/o/r/tree/main/skills/pdf',
    'https://github.com/o/r/blob/main/skills/pdf/SKILL.md',
    'https://github.com/o/r/blob/main/skills/pdf/SKILL.md?plain=1#L3',
    'https://raw.githubusercontent.com/o/r/main/skills/pdf/SKILL.md',
    'https://raw.githubusercontent.com/o/r/refs/heads/main/skills/pdf/SKILL.md',
  ]) assert.deepEqual(await parse(link), expected, link);
});

test('branch with a slash, tags and encoded folders', async () => {
  assert.deepEqual(await parse('https://github.com/o/r/tree/release/2.x/pdf'),
    { kind: 'git', url: 'https://github.com/o/r.git', path: 'pdf', ref: 'refs/heads/release/2.x' });
  assert.deepEqual(await parse('https://github.com/o/r/tree/v1.0'),
    { kind: 'git', url: 'https://github.com/o/r.git', path: '.', ref: 'refs/tags/v1.0' });
  assert.equal((await parse('https://github.com/o/r/tree/main/my%20skill') as { path: string }).path, 'my skill');
});

test('Gitea and GitLab views, repositories in groups', async () => {
  assert.deepEqual(await parse('https://git.example.org/team/skills/src/branch/main/pdf'),
    { kind: 'git', url: 'https://git.example.org/team/skills.git', path: 'pdf', ref: 'refs/heads/main' });
  assert.deepEqual(await parse('https://git.example.org/team/skills/src/tag/v1.0/pdf/SKILL.md'),
    { kind: 'git', url: 'https://git.example.org/team/skills.git', path: 'pdf', ref: 'refs/tags/v1.0' });
  assert.deepEqual(await parse('https://gitlab.com/group/sub/repo/-/tree/main/pdf'),
    { kind: 'git', url: 'https://gitlab.com/group/sub/repo.git', path: 'pdf', ref: 'refs/heads/main' });
});

test('a repository takes its main branch, a single file stays a file', async () => {
  for (const link of ['https://github.com/o/r', 'https://github.com/o/r.git', 'https://github.com/o/r/']) {
    assert.deepEqual(await parse(link), { kind: 'git', url: 'https://github.com/o/r.git', path: '.', ref: 'refs/heads/main' });
  }
  assert.deepEqual(await parse('file:///srv/skills.git/'), { kind: 'git', url: 'file:///srv/skills.git', path: '.', ref: 'refs/heads/main' });
  assert.deepEqual(await parse('https://example.org/skills/SKILL.md'), { kind: 'url', url: 'https://example.org/skills/SKILL.md' });
});

test('refusals say what to give instead', async () => {
  const refused: [string, RegExp][] = [
    ['github.com/o/r', /Нужна ссылка/],
    ['http://github.com/o/r', /https/],
    ['https://github.com/o', /нет владельца/],
    ['https://github.com/o/r/tree/missing/pdf', /не найдены/],
    ['https://github.com/o/r/blob/main/pdf/run.py', /Ссылка ведёт на файл/],
    ['https://git.example.org/o/r/src/commit/abc/pdf', /ссылка на коммит/],
    ['https://github.com/o/r/tree/main/../secret', /Недопустимый путь/],
  ];
  for (const [link, reason] of refused) await assert.rejects(parse(link), reason, link);
  await assert.rejects(parse('https://github.com/o/r', null), /основную ветку/);
});
