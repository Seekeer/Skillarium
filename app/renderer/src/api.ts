// What the window may ask of the app (src-tauri/src/requests.rs), and the answers.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Answer, ConfiguredLibrary, ConflictReport, ConflictResolution, SkillText, StatusReport } from './client.ts';

export type { Answer, ConflictFile, ConflictReport, ConflictResolution, LibraryStatus, SkillText } from './client.ts';

/** Which libraries the app works with. */
export interface Selection {
  /** A folder chosen for this app instead of the connected libraries; '' for none. */
  override: string;
  /** The library commands start from; null when there is nothing to work with. */
  base: string | null;
  libraries: ConfiguredLibrary[];
  source: '' | 'environment' | 'settings';
  valid: boolean;
}

/** How an agent may start a skill: "manual" — only the user's /name, "model" — only the agent itself. */
export type Invocation = 'auto' | 'manual' | 'model';
export type SkillRow = StatusReport['skills'][number] & { invocation: Invocation | null };
export type Status = Omit<StatusReport, 'skills'> & { skills: SkillRow[] };

export interface ConnectRequest {
  url: string;
  token: string;
  folder: string;
  name: string;
}

export interface About {
  app: string;
  packaged: boolean;
  engine: { path: string; version: string | null };
  channel: 'stable' | 'beta';
}

export interface UpdateState {
  state: 'idle' | 'development' | 'disabled' | 'checking' | 'downloading' | 'current' | 'ready' | 'error';
  version?: string;
  percent?: number;
  message?: string;
  checkedAt?: string;
  /** False: the update is downloaded but this build never installs it. */
  install?: boolean;
}

/** A command of `skillarium projects`; links and bindings cover every connected library. */
const projects = <T = unknown>(...args: string[]): Promise<Answer<T>> => invoke('projects', { args });
/** One about a single library: its folder, as the status reports it. */
const projectsIn = <T = unknown>(library: string, args: string[], input?: string): Promise<Answer<T>> => invoke('projects', { library, args, input });

export const api = {
  library: () => invoke<Selection>('library'),
  pickFolder: (title: string) => invoke<string | null>('pick_folder', { title }),
  async chooseLibrary(): Promise<{ path: string; valid: boolean } | null> {
    const path = await api.pickFolder('Папка библиотеки скиллов');
    return path === null ? null : { path, valid: await invoke<boolean>('use_library', { folder: path }) };
  },
  async resetLibrary(): Promise<Selection> {
    await invoke('use_library');
    return api.library();
  },
  defaultFolder: () => invoke<string>('default_folder'),
  chooseFolder: () => api.pickFolder('Куда положить библиотеку'),
  connect: (request: ConnectRequest) => invoke<Answer>('connect', { request }),

  status: () => projects<Status>('status'),
  async register(): Promise<Answer | null> {
    const project = await api.pickFolder('Папка проекта');
    return project === null ? null : projects('register', project);
  },
  unregister: (project: string) => projects('unregister', project),
  /** library: a library name for its own copy; omitted for the copy linked globally. */
  bind: (project: string, skill: string, library?: string) => projects('bind', project, skill, ...(library ? [library] : [])),
  /** entry: as the project file has it. */
  unbind: (project: string, entry: string, choice?: 'global' | 'library') => projects('unbind', project, entry, ...(choice ? [choice] : [])),
  setGlobal: (skill: string, enabled: boolean) => projects('global', skill, enabled ? 'on' : 'off'),
  prefer: (skill: string, library: string) => projects('prefer', skill, library),
  order: (names: string[]) => projects('order', ...names),
  disconnect: (name: string, force: boolean) => projects('disconnect', name, ...(force ? ['--force'] : [])),
  setPolicy: (skill: string, auto: boolean, library: string) => projectsIn(library, ['policy', skill, auto ? 'auto' : 'confirm']),
  skill: (library: string, name: string) => projectsIn<SkillText>(library, ['skill', name]),
  /** id: of the text that was shown. */
  edit: (library: string, name: string, id: string, text: string) => (
    projectsIn<{ published: boolean }>(library, ['edit', name, '-'], JSON.stringify({ id, text }))),
  conflicts: (library: string) => projectsIn<ConflictReport>(library, ['conflicts']),
  resolve: (library: string, request: ConflictResolution) => projectsIn(library, ['resolve', '-'], JSON.stringify(request)),

  about: () => invoke<About>('about'),
  updateState: () => invoke<UpdateState>('update_state'),
  checkUpdate: () => invoke<UpdateState>('check_update'),
  installUpdate: () => invoke<void>('install_update'),
  onUpdate(listener: (state: UpdateState) => void): () => void {
    const stop = listen<UpdateState>('update', (event) => listener(event.payload));
    return () => { void stop.then((unlisten) => unlisten()); };
  },
};

declare global {
  interface Window {
    /** For the tests, which replace the folder picker and what needs a server. */
    skills: typeof api;
  }
}
window.skills = api;
