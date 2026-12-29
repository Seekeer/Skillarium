// The matrix and the library list the window builds from the status (renderer/src/model.ts).
import assert from 'node:assert';
import test from 'node:test';
import {
  INVOCATION, buildMatrix, cellOf, dateCaption, explainEdit, filterRows, moveLibrary, problems, sortRows, syncCaption, type Project, type Row, type Sort,
} from '../../renderer/src/model.ts';
import type { Status } from '../../renderer/src/api.ts';

const global = (enabled = true) => ({ enabled, manual: false, pending: null, links: {} });

test('sorts copies by displayed values without mutating the source rows', () => {
  const rows = [
    { name: 'skill10', library: 'z', active: true, global: global(true), update: { policy: 'auto' } },
    { name: 'skill2', library: 'a', active: true, global: global(false), update: { policy: 'review' } },
    { name: 'skill1', library: 'a', active: false, global: global(true), update: null },
  ] as unknown as Row[];
  const sorted = (column: string, direction: Sort['direction'] = 'ascending') => sortRows(rows, { column, direction }).map((row) => row.name);
  assert.deepStrictEqual(sorted('skill'), ['skill1', 'skill2', 'skill10']);
  assert.deepStrictEqual(sorted('skill', 'descending'), ['skill10', 'skill2', 'skill1']);
  assert.deepStrictEqual(sorted('library'), ['skill2', 'skill1', 'skill10']);
  assert.deepStrictEqual(sorted('global'), ['skill1', 'skill2', 'skill10']);
  assert.deepStrictEqual(sorted('update'), ['skill1', 'skill2', 'skill10']);
  assert.deepStrictEqual(rows.map((row) => row.name), ['skill10', 'skill2', 'skill1']);
  const project = { path: '/project', skills: [{ skill: 'skill2', library: 'a', state: 'applied' }] } as unknown as Project;
  assert.deepStrictEqual(sortRows(rows, { column: 'project:/project', direction: 'descending' }, [project]).map((row) => row.name),
    ['skill2', 'skill10', 'skill1']);
});

test('dates sort by the moment, an unknown one first, and read as a day', () => {
  const rows = [
    { name: 'late', added: '2026-05-01T01:00:00+03:00' },
    { name: 'later', added: '2026-04-30T23:30:00Z' },
    { name: 'unknown', added: null },
  ] as unknown as Row[];
  assert.deepStrictEqual(sortRows(rows, { column: 'added', direction: 'ascending' }).map((row) => row.name), ['unknown', 'late', 'later']);
  assert.strictEqual(dateCaption('2026-05-01T12:00:00Z').text, '01.05.2026');
  for (const none of [null, 'nonsense']) assert.strictEqual(dateCaption(none).text, '—');
});

test('a refused edit is explained in plain words', () => {
  assert.match(explainEdit(['ERROR: Invalid skill a: SKILL.md needs frontmatter'], 'a'), /заголовка/);
  assert.match(explainEdit(['ERROR: Invalid skill a: SKILL.md name must match the folder'], 'a'), /name: a/);
  assert.match(explainEdit(['ERROR: Invalid skill a: SKILL.md needs a description'], 'a'), /description/);
  assert.match(explainEdit(['ERROR: READ-ONLY: library format 2'], 'a'), /Обновите/);
  assert.match(explainEdit(['ERROR: something else'], 'a'), /не изменился/);
});

// Two libraries: "shared" in both (team wins), "own" only in personal.
function status(): Status {
  return {
    state: 'bindings.json', format: null,
    library: 'C:\\team',
    libraries: [
      { name: 'team', path: 'C:\\team', url: '', repo: 'org/team', available: true, configured: true, skills: 1, format: null,
        sync: { time: '2026-11-08T10:00:00Z', ok: true, error: null } },
      { name: 'personal', path: 'C:\\personal', url: '', repo: 'me/skills', available: true, configured: true, skills: 2, format: null,
        sync: { time: '2026-11-08T10:00:00Z', ok: false, error: 'fetch failed' } },
    ],
    skills: [
      { name: 'shared', library: 'personal', entry: 'me/skills:shared', active: false, shadowedBy: 'team',
        copies: ['team', 'personal'], preferred: false, projects: [], update: null, description: null, added: null, changed: null, invocation: null,
        global: { ...global(), links: { 'C:\\home\\.agents\\skills\\shared': 'conflict' } } },
      { name: 'own', library: 'personal', entry: 'own', active: true, shadowedBy: null, copies: ['personal'],
        preferred: false, projects: [], update: null, description: null, added: null, changed: null, invocation: null, global: global() },
      { name: 'shared', library: 'team', entry: 'shared', active: true, shadowedBy: null, copies: ['team', 'personal'],
        preferred: false, projects: [], update: null, description: null, added: null, changed: null, invocation: null, global: global() },
    ],
    projects: [{
      path: 'C:\\work\\alpha', available: true, error: null,
      skills: [
        { name: 'me/skills:shared', skill: 'shared', library: 'personal', state: 'applied', links: {} },
        { name: 'gone/repo:lost', skill: 'lost', library: null, state: 'library-missing', links: {} },
        { name: 'offline', skill: 'offline', library: 'personal', state: 'library-unavailable', links: {} },
      ],
    }],
  };
}

test('one row per copy: the linked copy first, the shadowed one marked and labelled with its library', () => {
  const matrix = buildMatrix(status());
  assert.deepStrictEqual(matrix.rows.map((row) => row.key),
    ['|gone/repo:lost', 'personal|offline', 'personal|own', 'team|shared', 'personal|shared']);
  assert.strictEqual(matrix.multiple, true);
  const [lost, offline, own, linked, shadowed] = matrix.rows as [Row, Row, Row, Row, Row];
  assert.strictEqual(linked.label, 'shared');
  assert.strictEqual(shadowed.label, 'shared (personal)');
  assert.strictEqual(shadowed.shadowedBy, 'team');
  assert.strictEqual(shadowed.active, false);
  assert.strictEqual(own.label, 'own');
  assert.deepStrictEqual([lost.inLibrary, lost.label, lost.missing], [false, 'gone/repo:lost', 'библиотека не подключена']);
  assert.deepStrictEqual([offline.inLibrary, offline.label, offline.missing], [false, 'offline (personal)', 'библиотека недоступна']);
});

test('a project cell belongs to the copy its entry names', () => {
  const matrix = buildMatrix(status());
  const cell = (key: string) => cellOf(matrix.projects[0]!, matrix.rows.find((row) => row.key === key)!);
  assert.strictEqual(cell('team|shared'), null);
  assert.strictEqual(cell('personal|shared')?.name, 'me/skills:shared');
  assert.strictEqual(cell('|gone/repo:lost')?.state, 'library-missing');
  assert.strictEqual(cell('personal|offline')?.state, 'library-unavailable');
});

test('a row carries the invocation of its copy; skills outside the libraries have none', () => {
  const value = status();
  value.skills[0]!.invocation = 'manual';
  value.skills[1]!.invocation = 'auto';
  const byKey = Object.fromEntries(buildMatrix(value).rows.map((row) => [row.key, row.invocation]));
  assert.deepStrictEqual(byKey, {
    '|gone/repo:lost': null, 'personal|offline': null, 'personal|own': 'auto', 'team|shared': null, 'personal|shared': 'manual',
  });
  assert.deepStrictEqual(Object.keys(INVOCATION).sort(), ['auto', 'manual', 'model']);
});

test('the library filter keeps the rows of one library', () => {
  const { rows } = buildMatrix(status());
  assert.deepStrictEqual(filterRows(rows, 'team').map((row) => row.key), ['team|shared']);
  assert.strictEqual(filterRows(rows, '').length, rows.length);
});

test('library states are explained; global links of a shadowed copy are no problem', () => {
  const texts = problems(status()).map((item) => item.text);
  assert.ok(texts.some((text) => text.includes('«gone/repo:lost»') && text.includes('библиотека не подключена')));
  assert.ok(texts.some((text) => text.includes('«offline»') && text.includes('«personal» недоступна')));
  assert.ok(!texts.some((text) => text.includes('Глобальная установка')));
});

test('sync captions and the order after a move', () => {
  const [team, personal] = status().libraries as [Status['libraries'][number], Status['libraries'][number]];
  assert.strictEqual(syncCaption(team).tone, 'ok');
  assert.match(syncCaption(team).text, /^синхронизирована /);
  assert.deepStrictEqual([syncCaption(personal).tone, syncCaption(personal).error], ['error', 'fetch failed']);
  assert.strictEqual(syncCaption({ ...team, sync: null }).text, 'ещё не синхронизировалась');
  assert.strictEqual(syncCaption({ ...team, available: false }).text, 'папка библиотеки недоступна');
  const libraries = [...status().libraries, { name: 'local', configured: false }];
  assert.deepStrictEqual(moveLibrary(libraries, 'personal', -1), ['personal', 'team']);
  assert.deepStrictEqual(moveLibrary(libraries, 'team', 1), ['personal', 'team']);
  assert.strictEqual(moveLibrary(libraries, 'team', -1), null);
  assert.strictEqual(moveLibrary(libraries, 'local', -1), null);
});
