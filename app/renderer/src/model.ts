// Turns the status of the client into the matrix and the problem list shown by the app.
import type { ConflictFile, LibraryStatus, SkillRow, Status, UpdateState } from './api.ts';

export type Project = Status['projects'][number];
export type ProjectEntry = Project['skills'][number];
type GlobalAccess = SkillRow['global'];
type UpdatePolicy = NonNullable<SkillRow['update']>;

/** A copy of a skill, or an entry of a project that no connected library has. */
export interface Row {
  key: string;
  name: string;
  library: string | null;
  entry: string;
  label: string;
  active: boolean;
  shadowedBy: string | null;
  copies: string[];
  preferred: boolean;
  inLibrary: boolean;
  /** Why the library list has no such skill. */
  missing: string | null;
  global: GlobalAccess | null;
  update: UpdatePolicy | null;
  description: string | null;
  added: string | null;
  changed: string | null;
  invocation: SkillRow['invocation'];
}

export interface Matrix {
  rows: Row[];
  projects: Project[];
  libraries: LibraryStatus[];
  multiple: boolean;
}

/** Column: skill, library, added, changed, invocation, global, update or project:<path>. */
export interface Sort {
  column: string;
  direction: 'ascending' | 'descending';
}

export function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function parent(path: string): string {
  const index = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return index > 0 ? path.slice(0, index) : '';
}

export const CELL_TEXT: Record<ProjectEntry['state'], string> = {
  applied: 'подключён',
  pending: 'ждёт применения',
  conflict: 'место занято',
  'missing-skill': 'нет в библиотеке',
  'library-missing': 'библиотека не подключена',
  'library-unavailable': 'библиотека недоступна',
  unavailable: 'папка недоступна',
};

// Project entries whose skill is not a row of the library list, by the reason.
const MISSING_TAG: Partial<Record<ProjectEntry['state'], string>> = {
  'library-missing': 'библиотека не подключена',
  'library-unavailable': 'библиотека недоступна',
};

// Whether a project entry is the copy a row stands for.
function sameCopy(entry: ProjectEntry, row: Row): boolean {
  if (entry.skill !== row.name) return false;
  if (entry.library === null) return !row.inLibrary && row.library === null && row.entry === entry.name;
  return entry.library === row.library;
}

// One row per copy: a skill in several libraries has a row for each, the linked one first.
export function buildMatrix({ libraries, skills, projects }: Pick<Status, 'libraries' | 'skills' | 'projects'>): Matrix {
  const rank = (name: string | null): number => {
    const index = libraries.findIndex((library) => library.name === name);
    return index < 0 ? libraries.length : index;
  };
  const rows: Row[] = skills.map(({ name, library, entry, active, shadowedBy, copies, preferred, global, update, invocation, description, added, changed }) => ({
    key: `${library}|${name}`, name, library, entry, label: active ? name : `${name} (${library})`,
    active, shadowedBy, copies, preferred, inLibrary: true, missing: null, global, update, invocation, description, added, changed,
  }));
  for (const project of projects) {
    for (const entry of project.skills) {
      if (rows.some((row) => sameCopy(entry, row))) continue;
      const { library, skill: name } = entry;
      const qualified = library !== null || entry.name !== name;
      rows.push({
        key: `${library ?? ''}|${library === null ? entry.name : name}`, name, library, entry: entry.name,
        label: !qualified ? name : library === null ? entry.name : `${name} (${library})`,
        active: !qualified, shadowedBy: null, copies: [], preferred: false,
        inLibrary: false, missing: MISSING_TAG[entry.state] || 'нет в библиотеке', global: null, update: null,
        invocation: null, description: null, added: null, changed: null,
      });
    }
  }
  rows.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    || Number(right.active) - Number(left.active) || rank(left.library) - rank(right.library));
  return { rows, projects, libraries, multiple: libraries.length > 1 };
}

// Rows of one library; '' shows all of them.
export function filterRows(rows: Row[], library: string): Row[] {
  return library ? rows.filter((row) => row.library === library) : rows;
}

// Keep the matrix's original order for equal values (including duplicate copies).
export function sortRows(rows: Row[], sort: Sort, projects: Project[] = []): Row[] {
  const project = projects.find((item) => `project:${item.path}` === sort.column);
  const value = (row: Row): string | number => {
    switch (sort.column) {
      case 'skill': return row.name;
      case 'library': return row.library ?? (row.inLibrary ? '' : row.entry.split(':')[0]!);
      // Offsets differ between machines: compare the moments, not the texts.
      case 'added': case 'changed': return Date.parse(row[sort.column] ?? '') || 0;
      case 'invocation': return row.invocation || '';
      case 'global': return row.active && row.global ? Number(row.global.enabled) : -1;
      case 'update': return row.update ? Number(row.update.policy === 'auto') : -1;
      default: return project ? (cellOf(project, row)?.state || '') : '';
    }
  };
  const direction = sort.direction === 'descending' ? -1 : 1;
  return [...rows].sort((left, right) => {
    const a = value(left);
    const b = value(right);
    return direction * (typeof a === 'string' ? a.localeCompare(String(b), 'ru', { numeric: true }) : a - Number(b));
  });
}

export function cellOf(project: Project, row: Row): ProjectEntry | null {
  return project.skills.find((entry) => sameCopy(entry, row)) || null;
}

export interface SyncCaption {
  tone: 'ok' | 'none' | 'error';
  text: string;
  error?: string;
}

// The sync line of one library in the list.
export function syncCaption(library: Pick<LibraryStatus, 'available' | 'sync'>): SyncCaption {
  if (!library.available) return { tone: 'error', text: 'папка библиотеки недоступна' };
  const sync = library.sync;
  if (!sync) return { tone: 'none', text: 'ещё не синхронизировалась' };
  const when = new Date(sync.time);
  const at = Number.isNaN(when.getTime()) ? '' : ` ${when.toLocaleString('ru-RU')}`;
  if (sync.ok) return { tone: 'ok', text: `синхронизирована${at}` };
  return { tone: 'error', text: `синхронизация не удалась${at}`, error: sync.error || '' };
}

// The order of the connected libraries after moving one of them up (-1) or down (+1);
// null when it cannot move. Libraries given only for this run are not in the order.
export function moveLibrary(libraries: Pick<LibraryStatus, 'name' | 'configured'>[], name: string, delta: number): string[] | null {
  const names = libraries.filter((library) => library.configured).map((library) => library.name);
  const from = names.indexOf(name);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= names.length) return null;
  [names[from], names[to]] = [names[to]!, names[from]!];
  return names;
}

// How an agent may start a skill (src-tauri/src/invocation.rs): the cell text and its explanation.
export const INVOCATION: Record<NonNullable<Row['invocation']>, { text: string; hint: string }> = {
  auto: { text: 'Сам и вручную', hint: 'Агент запускает скилл сам, когда задача подходит под описание; можно вызвать и командой /имя.' },
  manual: { text: 'Только вручную', hint: 'Только командой /имя: в SKILL.md указано disable-model-invocation: true, агент скилл не видит.' },
  model: { text: 'Только сам', hint: 'Только агент: в SKILL.md указано user-invocable: false, в меню / скилла нет.' },
};

export function dateCaption(date: string | null): { text: string; hint: string } {
  const when = new Date(date ?? '');
  if (Number.isNaN(when.getTime())) return { text: '—', hint: 'В истории Git библиотеки этой даты нет' };
  return { text: when.toLocaleDateString('ru-RU'), hint: when.toLocaleString('ru-RU') };
}

// Why the client refused an edited SKILL.md (check_skill_text and assert_writable in client/src/library.rs).
export function explainEdit(messages: string[], name: string): string {
  const text = messages.join('\n');
  if (/needs frontmatter/.test(text)) return 'Не сохранено: файл должен начинаться с заголовка между двумя строками «---».';
  if (/name must match/.test(text)) return `Не сохранено: в заголовке должно остаться «name: ${name}», как у папки скилла.`;
  if (/needs a description/.test(text)) return 'Не сохранено: в заголовке должно быть непустое описание, «description: …».';
  if (/READ-ONLY/.test(text)) return 'Не сохранено: библиотека новее этой версии Skillarium. Обновите приложение.';
  return 'Не сохранено: файл не изменился.';
}

// Update policy of an external skill; pending: switched here, not yet merged into the library.
export function policyCaption(update: UpdatePolicy): string {
  if (update.pending) return 'Ждёт принятия';
  return update.policy === 'auto' ? 'Принимаются сами' : 'С подтверждением';
}

// One line about app updates for the settings window (states of src-tauri/src/updates.rs).
export function updateSummary(update: UpdateState | null): string {
  switch (update?.state) {
    case 'development': return 'Это сборка для разработки: она не обновляется. Обновления получает установленное приложение.';
    case 'disabled': return 'Автообновление выключено переменной SKILLARIUM_NO_UPDATES.';
    case 'checking': return 'Проверяю обновления…';
    case 'downloading': return `Загружаю версию ${update.version}${Number.isFinite(update.percent) ? ` — ${update.percent}%` : ''}…`;
    case 'ready': return update.install === false
      ? `Версия ${update.version} загружена, но установка выключена переменной SKILLARIUM_NO_INSTALL.`
      : `Версия ${update.version} загружена и установится при перезапуске.`;
    case 'current': return 'Установлена последняя версия.';
    case 'error': return `Проверить обновления не удалось: ${update.message}`;
    default: return 'Обновления ещё не проверялись.';
  }
}

export function checkedText(checkedAt: string | undefined): string {
  if (!checkedAt) return '';
  const when = new Date(checkedAt);
  return Number.isNaN(when.getTime()) ? '' : `Последняя проверка: ${when.toLocaleString('ru-RU')}`;
}

export function globalCaption(global: GlobalAccess): string {
  if (global.manual) return global.enabled ? 'Включено вручную' : 'Выключено вручную';
  if (global.pending) return 'Выключится после подключения';
  return global.enabled ? 'По умолчанию' : 'Выключено первым подключением';
}

// Lines carry no line ending: the result textarea reports CRLF as LF, so the ending is
// restored only when the result is saved (see Resolver.jsx, resultText).
export function lines(text: string | null | undefined): string[] {
  if (text === null || text === undefined) return [];
  const list = text.split(/\r?\n/);
  if (list.length > 1 && list[list.length - 1] === '') list.pop();
  return list;
}

// Splits two versions into runs of common lines and numbered differences, as merge tools show them.
export type Block = { type: 'same'; lines: string[] } | { type: 'diff'; index: number; left: string[]; right: string[] };
export type DiffBlock = Extract<Block, { type: 'diff' }>;

export function alignBlocks(left: string | null | undefined, right: string | null | undefined): Block[] {
  const a = lines(left);
  const b = lines(right);
  if (a.length * b.length > 4_000_000) return [{ type: 'diff', index: 0, left: a, right: b }];
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const blocks: Block[] = [];
  let diffs = 0;
  const same = (line: string): void => {
    const last = blocks.at(-1);
    if (last?.type === 'same') last.lines.push(line);
    else blocks.push({ type: 'same', lines: [line] });
  };
  const differ = (side: 'left' | 'right', line: string): void => {
    let last = blocks.at(-1);
    if (last?.type !== 'diff') {
      last = { type: 'diff', index: diffs, left: [], right: [] };
      blocks.push(last);
      diffs += 1;
    }
    last[side].push(line);
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { same(a[i]!); i += 1; j += 1; }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) { differ('left', a[i]!); i += 1; }
    else { differ('right', b[j]!); j += 1; }
  }
  for (; i < a.length; i += 1) differ('left', a[i]!);
  for (; j < b.length; j += 1) differ('right', b[j]!);
  return blocks;
}

// The editable result is one text split into a segment per block, so a later choice for a
// difference replaces exactly its own lines, even after hand edits elsewhere.
export const segmentText = (list: string[]): string => list.map((line) => `${line}\n`).join('');

export const PICKS = {
  mine: (block: DiffBlock) => block.left,
  library: (block: DiffBlock) => block.right,
  'mine-library': (block: DiffBlock) => [...block.left, ...block.right],
  'library-mine': (block: DiffBlock) => [...block.right, ...block.left],
};
/** Which side of a difference goes into the result, and in what order. */
export type Side = keyof typeof PICKS;

export function initialSegments(blocks: Block[]): string[] {
  return blocks.map((block) => segmentText(block.type === 'same' ? block.lines : block.left));
}

// Applies a whole-text edit to the segments: the changed range goes to the first segment it touches.
export function editSegments(segments: string[], text: string): { segments: string[]; touched: number[] } {
  const old = segments.join('');
  let start = 0;
  while (start < old.length && start < text.length && old[start] === text[start]) start += 1;
  let tail = 0;
  while (tail < old.length - start && tail < text.length - start
    && old[old.length - 1 - tail] === text[text.length - 1 - tail]) tail += 1;
  const end = old.length - tail;
  const starts: number[] = [];
  let offset = 0;
  for (const segment of segments) { starts.push(offset); offset += segment.length; }
  const span = (index: number): [number, number] => [starts[index]!, starts[index]! + segments[index]!.length];
  const indexes = segments.map((_, index) => index);
  let hit = start < end
    ? indexes.filter((index) => { const [from, to] = span(index); return from < end && to > start; })
    : indexes.filter((index) => { const [from, to] = span(index); return from <= start && start < to; });
  // Typing after the last character continues the segment that ends there.
  if (!hit.length) hit = [indexes.filter((index) => span(index)[1] === start && segments[index]).pop() ?? 0];
  const first = hit[0]!;
  const last = hit.at(-1)!;
  const next = [...segments];
  next[first] = segments[first]!.slice(0, start - starts[first]!) + text.slice(start, text.length - tail)
    + segments[last]!.slice(end - starts[last]!);
  for (let index = first + 1; index <= last; index += 1) next[index] = '';
  return { segments: next, touched: indexes.slice(first, last + 1) };
}

export function conflictSkills(files: ConflictFile[]): string[] {
  return [...new Set(files.map((file) => file.skill))];
}

function conflictPaths(links: Record<string, string>): string[] {
  return Object.entries(links).filter(([, state]) => state === 'conflict').map(([path]) => path);
}

export interface Problem {
  key: string;
  text: string;
  paths: string[];
}

export function problems(status: Pick<Status, 'projects' | 'skills'>): Problem[] {
  const list: Problem[] = [];
  for (const project of status.projects) {
    const name = basename(project.path);
    if (!project.available) {
      list.push({ key: `${project.path}|unavailable`, text: `Папка «${name}» недоступна. Регистрация и подключения сохранены; обслуживание продолжится, когда папка вернётся.`, paths: [project.path] });
    } else if (project.error) {
      list.push({ key: `${project.path}|error`, text: `Список скиллов в «${name}» не читается. Исправьте .agent-skills.json; ссылки в папке не изменялись.`, paths: [project.path] });
    }
    for (const entry of project.skills) {
      if (entry.state === 'conflict') {
        list.push({ key: `${project.path}|${entry.name}`, text: `«${entry.name}» не подключён к «${name}»: место занято другой папкой или ссылкой. Она сохранена; освободите место, и подключение завершится при следующей синхронизации.`, paths: conflictPaths(entry.links) });
      } else if (entry.state === 'missing-skill') {
        list.push({ key: `${project.path}|${entry.name}`, text: `«${entry.name}» есть в списке «${name}», но отсутствует в библиотеке.`, paths: [] });
      } else if (entry.state === 'library-missing') {
        list.push({ key: `${project.path}|${entry.name}`, text: `«${entry.name}» есть в списке «${name}», но его библиотека не подключена на этом компьютере. Скилл подключится, когда вы подключите эту библиотеку.`, paths: [] });
      } else if (entry.state === 'library-unavailable') {
        list.push({ key: `${project.path}|${entry.name}`, text: `«${entry.skill}» в «${name}»: папка библиотеки «${entry.library}» недоступна. Ссылки сохранены; подключение продолжится, когда папка вернётся.`, paths: [] });
      }
    }
  }
  // Global links belong to the copy that wins its name; another copy's links point elsewhere.
  for (const skill of status.skills) {
    if (!skill.active) continue;
    const paths = conflictPaths(skill.global.links);
    if (!paths.length) continue;
    list.push({
      key: `global|${skill.name}`,
      text: skill.global.enabled
        ? `Глобальная установка «${skill.name}» занята чужой папкой или ссылкой.`
        : `«${skill.name}» остаётся доступен глобально через чужую установку; она сохранена.`,
      paths,
    });
  }
  return list;
}
