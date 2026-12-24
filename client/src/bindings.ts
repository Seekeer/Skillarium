// Local skill availability: global links and project bindings of every connected library.
// Project lists live in each project's Git; registered paths, global choices and link
// ownership stay in local state that is never published. One state covers all libraries; a
// skill name in several of them is linked from the first library in the configured order
// unless another one is preferred for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  catalogLibraries, configuredLibraries, preferredLibraries, writeConfig, type CatalogLibrary, type ConfiguredLibrary,
} from './config.ts';
import { git, gitAnswer } from './git.ts';
import { SKILL_NAME, checkSkill, formatStatus, gitPath, libraryNames, parseRegistry, readRegistry, skillFolder, type FormatStatus, type Registry } from './library.ts';
import { AGENT_FOLDERS, agentLink, createLink, globalLinks, linkInfo, linkState, removeLink, type LinkState } from './links.ts';
import { waitForLock, type Lock } from './locks.ts';
import { addExcludeLine, linkSkill, readSyncStatus, type SyncStatus } from './sync.ts';
import {
  Failure, canonicalPath, compareText, covers, findKey, homeDir, isFile, isFolder, isInside, isObject, messageOf, pathKey, readText, samePath,
  stateDir, windows, withoutSlash, writeText, type Output,
} from './system.ts';

const PROJECT_LIST = '.agent-skills.json';
/** A project entry: "name", or "owner/repo:name" for the copy of one library. */
const ENTRY = /^(?:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+:)?([a-z0-9]+(?:-[a-z0-9]+)*)$/;

export interface GlobalChoice {
  enabled: boolean;
  manual: boolean;
  /** The project whose binding turns the global links off once it is applied. */
  pending: string | null;
}

interface LinkRecord {
  target: string;
  skill: string;
  project: string | null;
  exclude: { file: string; line: string } | null;
}

interface State {
  version: 1;
  /** The first library, for older engines; the state covers all of them. */
  library: string;
  projects: Record<string, { available: boolean; skills: string[] }>;
  global: Record<string, GlobalChoice>;
  links: Record<string, LinkRecord>;
  excludes: Record<string, string[]>;
}

/** What a project entry means on this machine; no library: the one it names is not connected. */
interface Entry {
  entry: string;
  name: string;
  library: CatalogLibrary | null;
}

/** Exit codes the app and scripts understand besides 0 and 1. */
export const NEEDS_CHOICE = 3;
export const NOT_APPLIED = 4;

export const bindingsFile = (): string => path.join(stateDir(), 'bindings.json');

/** Links and bindings span all libraries, so their changes wait for each other. */
export function bindingsLock(engine: string): Promise<Lock> {
  fs.mkdirSync(stateDir(), { recursive: true });
  return waitForLock(path.join(stateDir(), 'bindings.lock'), engine,
    'Skill links are being updated by another run; nothing changed. Retry later.');
}

/** A path in the temporary folder that no longer exists: what a test run leaves behind. */
function isDisposable(target: string): boolean {
  if (!target || fs.existsSync(target)) return false;
  // TEMP often holds an 8.3 name (C:\Users\ABCDEF~1), while targets of links are long.
  return [os.tmpdir(), windows ? path.join(homeDir(), 'AppData', 'Local', 'Temp') : '/tmp']
    .some((root) => isFolder(root) && isInside(canonicalPath(root), target));
}

export function projectKey(folder: string): string {
  if (!windows && isFolder(folder)) return fs.realpathSync(folder);
  return withoutSlash(path.resolve(folder));
}

function readProjectList(project: string): string[] {
  const file = path.join(project, PROJECT_LIST);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return [];
  let data: unknown;
  try { data = JSON.parse(readText(file)); } catch { data = null; }
  const valid = isObject(data) && data.version === 1 && Object.keys(data).every((key) => key === 'version' || key === 'skills')
    && Array.isArray(data.skills)
    && data.skills.every((item) => typeof item === 'string' && (ENTRY.exec(item)?.[1]?.length ?? 65) <= 64);
  if (!valid) throw new Failure(`Invalid project skill list preserved: ${file}`);
  return [...new Set((data as { skills: string[] }).skills)].sort(compareText);
}

function writeProjectList(project: string, names: string[]): void {
  const file = path.join(project, PROJECT_LIST);
  const text = `${JSON.stringify({ version: 1, skills: [...new Set(names)].sort(compareText) }, null, 2)}\n`;
  if (isFile(file) && fs.readFileSync(file, 'utf8') === text) return;
  // Only the working tree changes: staging and commits stay with the project workflow.
  writeText(file, text);
}

export class Bindings {
  readonly output: Output;
  /** The library of this command, for commands that need one; '' when nothing is connected. */
  readonly repo: string;
  catalog: CatalogLibrary[] = [];
  #commandLibrary: string;
  #copies = new Map<string, CatalogLibrary[]>();
  #winners = new Map<string, CatalogLibrary>();
  #preferred = new Map<string, string>();
  #state: State = { version: 1, library: '', projects: {}, global: {}, links: {}, excludes: {} };
  #saved = '';

  private constructor(output: Output, repo: string, commandLibrary: string) {
    this.output = output;
    this.repo = repo;
    this.#commandLibrary = commandLibrary;
  }

  /**
   * commandLibrary: the library given to this command explicitly; it joins the catalog even
   * when it is not connected ('' when the command was given none).
   */
  static async load(output: Output, repo: string, commandLibrary: string): Promise<Bindings> {
    const bindings = new Bindings(output, repo, commandLibrary);
    await bindings.#loadCatalog();
    bindings.#loadState();
    return bindings;
  }

  #warn(message: string): void {
    this.output.err(`WARNING: ${message}`);
  }

  // --- Catalog -----------------------------------------------------------------------

  async #loadCatalog(): Promise<void> {
    this.catalog = await catalogLibraries(this.#commandLibrary);
    this.#copies.clear();
    this.#winners.clear();
    this.#preferred = preferredLibraries();
    for (const library of this.catalog) {
      if (!library.available) continue;
      try {
        library.skills = libraryNames(library.path);
      } catch (error) {
        // An unreadable registry must not unlink the library's skills: treat it as offline.
        this.#warn(`${library.name}: ${messageOf(error)}`);
        library.available = false;
        continue;
      }
      for (const name of library.skills) this.#copies.set(name, [...this.#copies.get(name) ?? [], library]);
    }
    for (const [name, copies] of this.#copies) {
      this.#winners.set(name, copies.find((library) => library.name === this.#preferred.get(name)) ?? copies[0]!);
    }
  }

  hasSkill(name: string): boolean {
    return this.#copies.has(name);
  }

  #libraryOfTarget(target: string): CatalogLibrary | null {
    return this.catalog.find((library) => isInside(path.join(library.path, 'skills'), target)) ?? null;
  }

  #resolve(entry: string): Entry {
    const at = entry.lastIndexOf(':');
    if (at > 0) {
      const id = entry.slice(0, at).toLowerCase();
      return { entry, name: entry.slice(at + 1), library: this.catalog.find((library) => library.repoId?.toLowerCase() === id) ?? null };
    }
    let library = this.#winners.get(entry) ?? null;
    if (!library) {
      // A library that is only unavailable (a disconnected drive) has no winners, yet the
      // links recorded into it still say which copy the entry means.
      for (const record of Object.values(this.#state.links)) {
        const owner = record.skill === entry ? this.#libraryOfTarget(record.target) : null;
        if (owner && !owner.available) {
          library = owner;
          break;
        }
      }
    }
    return { entry, name: entry, library };
  }

  /** Why a skill of a library cannot be linked; null when it can. */
  async #problem(name: string, library: CatalogLibrary | null | undefined): Promise<string | null> {
    if (!library?.available) return `Skill is not in a connected library: ${name}`;
    try {
      await checkSkill(this.output, library.path, name);
      return null;
    } catch (error) { return messageOf(error); }
  }

  // --- State -------------------------------------------------------------------------

  #loadState(): void {
    const file = bindingsFile();
    if (fs.existsSync(file)) {
      let loaded: unknown;
      try { loaded = JSON.parse(readText(file)); } catch { loaded = null; }
      if (!isObject(loaded) || loaded.version !== 1 || typeof loaded.library !== 'string'
        || !['projects', 'global', 'links', 'excludes'].every((key) => isObject((loaded as Record<string, unknown>)[key]))) {
        throw new Failure(`Invalid local bindings state preserved: ${file}`);
      }
      this.#state = loaded as unknown as State;
      this.#saved = JSON.stringify(loaded);
    }
    this.#state.library = this.catalog[0]?.path ?? this.repo;
  }

  #save(): void {
    const text = JSON.stringify(this.#state);
    if (text === this.#saved) return;
    fs.mkdirSync(stateDir(), { recursive: true });
    writeText(bindingsFile(), `${JSON.stringify(this.#state, null, 2)}\n`);
    this.#saved = text;
  }

  #choice(name: string): GlobalChoice {
    return Object.hasOwn(this.#state.global, name) ? this.#state.global[name]! : { enabled: true, manual: false, pending: null };
  }

  #record(link: string): LinkRecord | undefined {
    const key = findKey(this.#state.links, link);
    return key === undefined ? undefined : this.#state.links[key];
  }

  #setRecord(link: string, skill: string, project: string | null, exclude: LinkRecord['exclude']): void {
    this.#forget(link);
    this.#state.links[link] = { target: linkInfo(link)?.target ?? '', skill, project, exclude };
  }

  #forget(link: string): void {
    const key = findKey(this.#state.links, link);
    if (key !== undefined) delete this.#state.links[key];
  }

  #projectSkills(project: string): string[] {
    // The current list of an available project, or the last one seen while it was available.
    if (isFolder(project)) try { return readProjectList(project); } catch { /* the last valid list */ }
    return this.#state.projects[project]?.skills ?? [];
  }

  // --- Exclude files of projects --------------------------------------------------------

  /** Exclude file and path prefix of a Git work tree; null outside Git. */
  async #excludeOf(project: string): Promise<{ file: string; prefix: string } | null> {
    if (await gitAnswer(project, ['rev-parse', '--is-inside-work-tree']) !== 'true') return null;
    const prefix = await git(this.output, project, ['rev-parse', '--show-prefix']);
    return { file: await gitPath(this.output, project, 'info/exclude'), prefix: prefix.replace(/[[\]*?\\]/g, '\\$&') };
  }

  #addExclude(file: string, line: string): void {
    if (!addExcludeLine(file, line)) return;
    const key = findKey(this.#state.excludes, file) ?? file;
    this.#state.excludes[key] = [...new Set([...this.#state.excludes[key] ?? [], line])];
  }

  /** Removes only the lines this client added and no recorded link still needs. */
  #pruneExcludes(): boolean {
    const used = new Set(Object.values(this.#state.links).filter((record) => record.exclude)
      .map(({ exclude }) => `${pathKey(exclude!.file)}\t${exclude!.line}`));
    let ok = true;
    for (const [file, owned] of Object.entries(this.#state.excludes)) {
      const kept = owned.filter((line) => {
        if (used.has(`${pathKey(file)}\t${line}`)) return true;
        try {
          if (fs.existsSync(file)) {
            const lines = fs.readFileSync(file, 'utf8').split('\n');
            const at = lines.findIndex((item) => item.replace(/\r$/, '') === line);
            if (at >= 0) writeText(file, lines.toSpliced(at, 1).join('\n'));
          }
          return false;
        } catch (error) {
          this.#warn(messageOf(error));
          ok = false;
          return true;
        }
      });
      if (kept.length) this.#state.excludes[file] = kept;
      else delete this.#state.excludes[file];
    }
    return ok;
  }

  // --- Links --------------------------------------------------------------------------

  /** Removes a link only while it still points where this client created it. */
  #removeOwned(link: string): boolean {
    const record = this.#record(link);
    if (!record) return true;
    const info = linkInfo(link);
    if (info?.target && samePath(info.target, record.target)) {
      try { removeLink(link); } catch (error) {
        this.#warn(messageOf(error));
        return false;
      }
      this.output.out(`UNLINKED: ${link}`);
    } else if (info) this.#warn(`Changed link preserved: ${link}`);
    this.#forget(link);
    return true;
  }

  #linkProject(project: string, item: Entry, exclude: { file: string; prefix: string } | null): boolean {
    const target = skillFolder(item.library!.path, item.name);
    let applied = true;
    for (const agent of AGENT_FOLDERS) {
      const link = agentLink(project, agent, item.name);
      const line = `/${exclude?.prefix ?? ''}${agent}/skills/${item.name}`;
      try {
        const state = linkState(link, target);
        if (state === 'conflict') {
          this.#warn(`CONFLICT (kept): ${link}`);
          applied = false;
          continue;
        }
        // Exclude first so Git never reports the machine-specific link.
        if (exclude) this.#addExclude(exclude.file, line);
        if (state === 'missing') {
          createLink(link, target);
          this.output.out(`LINKED: ${link}`);
        }
        this.#setRecord(link, item.entry, project, exclude && { file: exclude.file, line });
      } catch (error) {
        this.#warn(`Link failed: ${link} (${messageOf(error)})`);
        applied = false;
      }
    }
    return applied;
  }

  async #applyProject(project: string): Promise<boolean> {
    const known = this.#state.projects[project]!;
    if (!isFolder(project)) {
      this.#warn(`UNAVAILABLE (kept): ${project}`);
      known.available = false;
      return true;
    }
    let names: string[];
    try { names = readProjectList(project); } catch (error) {
      this.#warn(messageOf(error));
      known.available = true;
      return false;
    }
    const exclude = await this.#excludeOf(project);
    this.#state.projects[project] = { available: true, skills: names };
    let ok = true;
    const items = new Map<string, Entry>();
    for (const entry of names) {
      const item = this.#resolve(entry);
      const taken = items.get(item.name);
      if (taken) {
        this.#warn(`DUPLICATE (not applied): ${entry} in ${project}; ${taken.entry} is bound already`);
        ok = false;
      } else items.set(item.name, item);
    }
    // A link stays while its entry still resolves to the same copy; an offline library keeps it.
    for (const [link, record] of Object.entries(this.#state.links)) {
      if (!record.project || !samePath(record.project, project)) continue;
      const keep = [...items.values()].some(({ entry, name, library }) => record.skill === entry && library
        && (!library.available || (library.skills.includes(name) && samePath(record.target, skillFolder(library.path, name)))));
      if (!keep && !this.#removeOwned(link)) ok = false;
    }
    for (const item of items.values()) {
      if (!item.library) {
        this.#warn(`LIBRARY NOT CONNECTED (not applied): ${item.entry} in ${project}`);
        ok = false;
      } else if (!item.library.available) {
        this.#warn(`LIBRARY UNAVAILABLE (kept): ${item.entry} in ${project}`);
      } else if (await this.#problem(item.name, item.library)) {
        this.#warn(`NOT IN LIBRARY (not applied): ${item.entry} in ${project}`);
        ok = false;
      } else if (this.#linkProject(project, item, exclude)) {
        // The automatic global choice of a UI connection waits for its success.
        const { pending } = this.#choice(item.name);
        if (pending && samePath(pending, project)) this.#state.global[item.name] = { enabled: false, manual: false, pending: null };
      } else ok = false;
    }
    return ok;
  }

  async #applyGlobal(name: string): Promise<boolean> {
    const library = this.#winners.get(name)!;
    const target = skillFolder(library.path, name);
    const links = globalLinks(name);
    let ok = true;
    if (this.#choice(name).enabled) {
      // A link someone else made to the same folder stays theirs: only links this run
      // created, or ones recorded before, become the client's own.
      const foreign = new Set(links.filter((link) => linkInfo(link) && !this.#record(link)));
      try { await linkSkill(this.output, library.path, name); } catch (error) {
        this.#warn(messageOf(error));
        ok = false;
      }
      for (const link of links) {
        if (!foreign.has(link) && linkState(link, target) === 'linked') this.#setRecord(link, name, null, null);
      }
      return ok;
    }
    for (const link of links) {
      const state = linkState(link, target);
      const record = this.#record(link);
      if (state === 'linked' && record && samePath(record.target, linkInfo(link)?.target ?? '')) {
        try { removeLink(link); } catch (error) {
          this.#warn(messageOf(error));
          ok = false;
          continue;
        }
        this.output.out(`UNLINKED: ${link}`);
      } else if (state !== 'missing') this.#warn(`Foreign global install kept: ${link}`);
      this.#forget(link);
    }
    return ok;
  }

  /**
   * Global links whose copy no longer wins its name, of a skill the library dropped, or
   * into a vanished temporary library. Links of an offline or foreign library are kept.
   */
  #removeStale(): boolean {
    let ok = true;
    for (const [link, record] of Object.entries(this.#state.links)) {
      if (record.project) continue;
      const owner = this.#libraryOfTarget(record.target);
      if (owner ? !owner.available || this.#winners.get(record.skill) === owner : !isDisposable(record.target)) continue;
      if (!this.#removeOwned(link)) ok = false;
    }
    return ok;
  }

  /** Brings the links of every registered project and global folder to the saved choices. */
  async apply(): Promise<boolean> {
    let ok = true;
    for (const project of Object.keys(this.#state.projects)) if (!await this.#applyProject(project)) ok = false;
    // A pending automatic choice is dropped together with the binding that requested it.
    for (const [name, choice] of Object.entries(this.#state.global)) {
      if (choice.pending === null) continue;
      const project = this.#state.projects[findKey(this.#state.projects, choice.pending) ?? ''];
      if (!project?.skills.some((entry) => this.#resolve(entry).name === name)) choice.pending = null;
    }
    if (!this.#removeStale()) ok = false;
    for (const name of [...this.#winners.keys()].sort(compareText)) if (!await this.#applyGlobal(name)) ok = false;
    if (!this.#pruneExcludes()) ok = false;
    this.#save();
    return ok;
  }

  // --- Commands of projects ---------------------------------------------------------------

  /** A UI connection hides a default global skill once the connection is applied. */
  #requestAutoOff(name: string, project: string): void {
    const choice = this.#choice(name);
    if (choice.manual || !choice.enabled || choice.pending) return;
    this.#state.global[name] = { enabled: true, manual: false, pending: project };
  }

  #isApplied(project: string, entry: string): boolean {
    const { name, library } = this.#resolve(entry);
    return library !== null
      && AGENT_FOLDERS.every((agent) => linkState(agentLink(project, agent, name), skillFolder(library.path, name)) === 'linked');
  }

  #registered(folder: string): string {
    const project = findKey(this.#state.projects, projectKey(folder));
    if (project === undefined) throw new Failure(`Project is not registered: ${folder}`);
    return project;
  }

  #available(folder: string): string {
    const project = this.#registered(folder);
    if (!isFolder(project)) throw new Failure(`Project folder unavailable; registration kept: ${project}`);
    return project;
  }

  async register(folder: string): Promise<number> {
    if (!isFolder(folder)) throw new Failure(`Project folder not found: ${folder}`);
    const key = projectKey(folder);
    if (this.catalog.some((library) => covers(library.path, key))) throw new Failure('The library itself cannot be a project.');
    const project = findKey(this.#state.projects, key) ?? key;
    const names = readProjectList(project);
    this.#state.projects[project] ??= { available: true, skills: [] };
    for (const entry of names) this.#requestAutoOff(this.#resolve(entry).name, project);
    this.#save();
    if (!await this.apply()) this.#warn('Some bindings need attention; see status.');
    const missing = names.find((entry) => !this.#isApplied(project, entry));
    if (missing === undefined) return 0;
    this.#warn(`Binding not applied: ${missing} in ${project}`);
    return NOT_APPLIED;
  }

  async unregister(folder: string): Promise<number> {
    const project = this.#registered(folder);
    const available = isFolder(project);
    for (const [link, record] of Object.entries(this.#state.links)) {
      if (!record.project || !samePath(record.project, project)) continue;
      if (!available) this.#forget(link);
      else if (!this.#removeOwned(link)) return 1;
    }
    delete this.#state.projects[project];
    for (const choice of Object.values(this.#state.global)) {
      if (choice.pending !== null && samePath(choice.pending, project)) choice.pending = null;
    }
    this.#save();
    await this.apply();
    return 0;
  }

  /** libraryName: the project gets that library's copy; without it the copy linked globally. */
  async bind(folder: string, name: string, libraryName = ''): Promise<number> {
    const project = this.#available(folder);
    let entry = name;
    let library = this.#winners.get(name);
    if (libraryName) {
      library = this.catalog.find((item) => item.name === libraryName);
      if (!library) throw new Failure(`Library is not connected: ${libraryName}`);
      if (!library.repoId) throw new Failure(`Library ${libraryName} has no origin; a project cannot name it.`);
      // The same entry for every colleague.
      entry = `${library.repoId}:${name}`;
    }
    const problem = await this.#problem(name, library);
    if (problem) {
      this.#warn(problem);
      throw new Failure(libraryName ? `Skill is not in library ${libraryName}: ${name}` : `Skill is not in a connected library: ${name}`);
    }
    // Another copy of the same skill in this project is replaced.
    const names = readProjectList(project).filter((item) => this.#resolve(item).name !== name);
    this.#requestAutoOff(name, project);
    this.#save();
    writeProjectList(project, [...names, entry]);
    if (!await this.apply()) this.#warn('Some other bindings need attention; see status.');
    if (this.#isApplied(project, entry)) return 0;
    this.#warn(`Binding saved but not applied: ${entry} in ${project}`);
    return NOT_APPLIED;
  }

  async unbind(folder: string, given: string, choice = ''): Promise<number> {
    if (!['', 'global', 'library'].includes(choice)) throw new Failure(`Unknown choice: ${choice}`);
    const project = this.#available(folder);
    const names = readProjectList(project);
    let entry = given;
    // The plain skill name also removes its library-qualified entry.
    if (!names.includes(entry)) {
      const same = names.filter((item) => this.#resolve(item).name === given);
      if (same.length === 1) entry = same[0]!;
    }
    const { name } = this.#resolve(entry);
    if (names.includes(entry) && !choice) {
      const elsewhere = Object.keys(this.#state.projects).some((other) => !samePath(other, project)
        && this.#projectSkills(other).some((item) => this.#resolve(item).name === name));
      if (!elsewhere) {
        // The UI asks; cancelling keeps the binding because nothing changed yet.
        const decision: LastProjectDecision = {
          decision: 'last-project', skill: name, project, global: this.#choice(name), choices: ['global', 'library'],
        };
        this.output.json(decision);
        return NEEDS_CHOICE;
      }
    }
    if (choice) {
      this.#state.global[name] = { enabled: choice === 'global', manual: true, pending: null };
      this.#save();
    }
    writeProjectList(project, names.filter((item) => item !== entry));
    if (!await this.apply()) this.#warn('Some other bindings need attention; see status.');
    return AGENT_FOLDERS.some((agent) => this.#record(agentLink(project, agent, name))) ? 1 : 0;
  }

  async setGlobal(name: string, value: string): Promise<number> {
    if (value !== 'on' && value !== 'off') {
      this.#warn('Expected on or off.');
      return 2;
    }
    const library = this.#winners.get(name);
    const problem = await this.#problem(name, library);
    if (problem) {
      this.#warn(problem);
      throw new Failure(`Skill is not in a connected library: ${name}`);
    }
    this.#state.global[name] = { enabled: value === 'on', manual: true, pending: null };
    this.#save();
    if (!await this.apply()) this.#warn('Some other bindings need attention; see status.');
    const target = skillFolder(library!.path, name);
    return globalLinks(name).every((link) => (linkState(link, target) === 'linked') === (value === 'on')) ? 0 : 1;
  }

  // --- Status ---------------------------------------------------------------------------------

  async status(): Promise<number> {
    const projects: ProjectStatus[] = [];
    for (const project of Object.keys(this.#state.projects).sort(compareText)) projects.push(await this.#projectStatus(project));
    const libraries: LibraryStatus[] = [];
    const skills: SkillStatus[] = [];
    for (const library of this.catalog) {
      libraries.push(await libraryStatus(library));
      if (!library.available) continue;
      const updates = await updatePolicies(library.path);
      for (const name of library.skills) {
        const winner = this.#winners.get(name)!;
        const active = winner === library;
        skills.push({
          name,
          library: library.name,
          entry: active || !library.repoId ? name : `${library.repoId}:${name}`,
          active,
          shadowedBy: active ? null : winner.name,
          copies: this.#copies.get(name)!.map((copy) => copy.name),
          preferred: this.#preferred.has(name),
          projects: projects.filter((project) => project.skills.some((item) => item.skill === name && item.library === library.name))
            .map((project) => project.path),
          update: updates.get(name) ?? null,
          global: {
            ...this.#choice(name),
            links: Object.fromEntries(globalLinks(name).map((link) => [link, linkState(link, skillFolder(library.path, name))])),
          },
        });
      }
    }
    // Nothing is connected once the last library was disconnected.
    const format = this.repo ? await formatStatus(this.repo) : null;
    const report: StatusReport = { library: this.repo, state: bindingsFile(), format, libraries, skills, projects };
    this.output.json(report);
    return 0;
  }

  async #projectStatus(project: string): Promise<ProjectStatus> {
    const available = isFolder(project);
    let error: ProjectStatus['error'] = null;
    if (available) try { readProjectList(project); } catch { error = 'invalid-list'; }
    const skills: ProjectSkillStatus[] = [];
    for (const entry of this.#projectSkills(project)) {
      const { name, library } = this.#resolve(entry);
      const links: Record<string, LinkState> = {};
      let state: ProjectSkillStatus['state'] = 'applied';
      if (!available) state = 'unavailable';
      else if (!library) state = 'library-missing';
      else if (!library.available) state = 'library-unavailable';
      else if (await this.#problem(name, library)) state = 'missing-skill';
      else {
        for (const agent of AGENT_FOLDERS) {
          const link = agentLink(project, agent, name);
          links[link] = linkState(link, skillFolder(library.path, name));
        }
        const found = Object.values(links);
        if (found.includes('conflict')) state = 'conflict';
        else if (found.includes('missing')) state = 'pending';
      }
      skills.push({ name: entry, skill: name, library: library?.name ?? null, state, links });
    }
    return { path: project, available, error, skills };
  }

  // --- Connected libraries: order, preferred copies, disconnection --------------------------------

  async libraries(): Promise<number> {
    if (!this.catalog.length) this.output.out('No library is connected.');
    for (const [index, library] of this.catalog.entries()) {
      let line = `${index + 1}. ${library.name}  ${library.path}`;
      if (library.repoId) line += `  (${library.repoId})`;
      if (!library.configured) line += '  [this command only]';
      if (!library.available) line += '  UNAVAILABLE';
      else {
        const sync = await readSyncStatus(library.path);
        if (sync) line += sync.ok ? `  synced ${sync.time}` : `  SYNC FAILED ${sync.time}: ${sync.error}`;
      }
      this.output.out(line);
    }
    for (const name of [...this.#copies.keys()].sort(compareText)) {
      const copies = this.#copies.get(name)!;
      if (copies.length < 2) continue;
      const winner = this.#winners.get(name)!;
      const others = copies.filter((library) => library !== winner).map((library) => library.name).join(', ');
      this.output.out(`CONFLICT ${name}: linked from ${winner.name}${this.#preferred.has(name) ? ' (preferred)' : ''}; also in ${others}`);
    }
    return 0;
  }

  async #reapply(libraries: ConfiguredLibrary[], prefer = preferredLibraries()): Promise<boolean> {
    writeConfig(libraries, prefer);
    await this.#loadCatalog();
    if (this.catalog[0]) this.#state.library = this.catalog[0].path;
    return this.apply();
  }

  /** These libraries first, in this order; an earlier one wins a skill name. */
  async order(names: string[]): Promise<number> {
    const configured = await configuredLibraries();
    const first = names.map((name) => findConfigured(configured, name));
    if (new Set(names).size !== names.length) throw new Failure('Each library is named once.');
    const ok = await this.#reapply([...first, ...configured.filter((item) => !names.includes(item.name))]);
    await this.libraries();
    return this.#linksResult(ok);
  }

  /** Takes this library's copy of a skill on this machine; auto: by the order of the list. */
  async prefer(name: string, library: string): Promise<number> {
    const configured = await configuredLibraries();
    const prefer = preferredLibraries();
    if (library === 'auto') prefer.delete(name);
    else {
      findConfigured(configured, library);
      if (!this.#copies.get(name)?.some((copy) => copy.name === library)) throw new Failure(`Skill ${name} is not in library ${library}.`);
      prefer.set(name, library);
    }
    const ok = await this.#reapply(configured, prefer);
    const winner = this.#winners.get(name);
    if (winner) this.output.out(`${name} is linked from ${winner.name}`);
    return this.#linksResult(ok);
  }

  #linksResult(ok: boolean): number {
    if (!ok) this.#warn('Some links need attention; see status.');
    return ok ? 0 : NOT_APPLIED;
  }

  /** Removes the library's links and its configuration entry; the clone stays on disk. */
  async disconnect(name: string, flag = ''): Promise<number> {
    if (flag && !/^--?force$/i.test(flag)) throw new Failure(`Unknown option: ${flag}`);
    const configured = await configuredLibraries();
    findConfigured(configured, name);
    const library = this.catalog.find((item) => item.name === name)!;
    if (!flag && isFolder(library.path)) {
      const changes = await gitAnswer(library.path, ['status', '--porcelain', '--', 'skills', 'sources.json']);
      const ahead = await gitAnswer(library.path, ['rev-list', '@{upstream}..HEAD']);
      if (changes || ahead) {
        throw new Failure(`Library ${name} has unpublished changes; let them publish (sync) first, or pass --force. `
          + `The clone stays in ${library.path} either way.`);
      }
    }
    const root = path.join(library.path, 'skills');
    let ok = true;
    for (const [link, record] of Object.entries(this.#state.links)) {
      if (isInside(root, record.target) && !this.#removeOwned(link)) ok = false;
    }
    // Links this client did not record are not its own: they stay, with a note.
    for (const link of library.skills.flatMap(globalLinks)) {
      const target = linkInfo(link)?.target;
      if (target && isInside(root, target)) this.#warn(`Unrecorded link into the disconnected library kept: ${link}`);
    }
    if (!ok) {
      this.#save();
      throw new Failure(`Some links of ${name} could not be removed; the library stays connected.`);
    }
    if (this.#commandLibrary && samePath(this.#commandLibrary, library.path)) this.#commandLibrary = '';
    const prefer = new Map([...preferredLibraries()].filter(([, chosen]) => chosen !== name));
    if (!await this.#reapply(configured.filter((item) => item.name !== name), prefer)) this.#warn('Some links need attention; see status.');
    this.output.out(`DISCONNECTED: ${name}; the clone stays in ${library.path}`);
    return 0;
  }
}

function findConfigured(configured: ConfiguredLibrary[], name: string): ConfiguredLibrary {
  const found = configured.find((item) => item.name === name);
  if (!found) {
    throw new Failure(`Library is not connected: ${name} (connected: ${configured.map((item) => item.name).join(', ')})`);
  }
  return found;
}

export interface ProjectSkillStatus {
  /** The entry as the project file has it. */
  name: string;
  skill: string;
  library: string | null;
  state: 'applied' | 'pending' | 'conflict' | 'missing-skill' | 'library-missing' | 'library-unavailable' | 'unavailable';
  links: Record<string, LinkState>;
}

export interface ProjectStatus {
  path: string;
  available: boolean;
  error: 'invalid-list' | null;
  skills: ProjectSkillStatus[];
}

export interface SkillStatus {
  name: string;
  library: string;
  /** What a project writes to get this very copy. */
  entry: string;
  /** This copy is the one linked globally. */
  active: boolean;
  shadowedBy: string | null;
  copies: string[];
  preferred: boolean;
  projects: string[];
  update: UpdatePolicy | null;
  global: GlobalChoice & { links: Record<string, LinkState> };
}

/** The answer of `projects status`, also read by the app of 0.2.x. */
export interface StatusReport {
  library: string;
  state: string;
  format: FormatStatus | null;
  libraries: LibraryStatus[];
  skills: SkillStatus[];
  projects: ProjectStatus[];
}

/** The answer to unbinding a skill from its last project: a person has to choose. */
export interface LastProjectDecision {
  decision: 'last-project';
  skill: string;
  project: string;
  global: GlobalChoice;
  choices: ['global', 'library'];
}

export interface LibraryStatus {
  name: string;
  path: string;
  url: string;
  repo: string | null;
  available: boolean;
  configured: boolean;
  skills: number;
  format: FormatStatus | null;
  sync: SyncStatus | null;
}

async function libraryStatus(library: CatalogLibrary): Promise<LibraryStatus> {
  // A library whose registry cannot be read is unavailable for linking, yet its folder is there.
  const present = isFolder(library.path);
  return {
    name: library.name,
    path: library.path,
    url: library.url,
    repo: library.repoId,
    available: library.available,
    configured: library.configured,
    skills: library.skills.length,
    format: present ? await formatStatus(library.path).catch(() => null) : null,
    sync: present ? await readSyncStatus(library.path) : null,
  };
}

export interface UpdatePolicy {
  source: string;
  policy: 'auto' | 'confirm';
  /** A local switch not yet merged into main. */
  pending: boolean;
}

/** External source and update policy of the skills of one library, by name. */
async function updatePolicies(repo: string): Promise<Map<string, UpdatePolicy>> {
  let local: Registry['skills'] = {};
  let shared: Registry['skills'] = {};
  try { local = readRegistry(repo).skills; } catch { /* nothing to show */ }
  try { shared = parseRegistry(await gitAnswer(repo, ['show', 'refs/remotes/origin/main:sources.json']) ?? '').skills; } catch { /* no origin */ }
  const result = new Map<string, UpdatePolicy>();
  for (const [name, entry] of Object.entries(local)) {
    if (!SKILL_NAME.test(name) || entry.source?.kind === 'local') continue;
    const automatic = Boolean(entry.auto_update);
    const merged = Object.hasOwn(shared, name) ? Boolean(shared[name]!.auto_update) : automatic;
    const folder = entry.source?.path;
    result.set(name, {
      source: `${entry.source?.url ?? ''}${folder && folder !== '.' ? ` ${folder}` : ''}`,
      policy: automatic ? 'auto' : 'confirm',
      pending: merged !== automatic,
    });
  }
  return result;
}
