// What the window may ask of the main process (main/preload.ts), and the answers.
import type { Answer, ConfiguredLibrary, ConflictReport, ConflictResolution, StatusReport } from '../../client/src/index.ts';
import type { Invocation } from '../main/invocation.ts';
import type { UpdateState } from '../main/updates.ts';

export type { Answer, ConflictFile, ConflictReport, ConflictResolution, LibraryStatus } from '../../client/src/index.ts';
export type { UpdateState } from '../main/updates.ts';

/** Which libraries the app works with. */
export interface Selection {
  /** A folder chosen for this app instead of the connected libraries; '' for none. */
  override: string;
  /** The library commands start from; null when there is nothing to work with. */
  base: string | null;
  libraries: ConfiguredLibrary[];
  source: '' | 'environment' | 'settings' | 'development';
  valid: boolean;
}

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

export interface SkillsApi {
  library(): Promise<Selection>;
  chooseLibrary(): Promise<{ path: string; valid: boolean } | null>;
  resetLibrary(): Promise<Selection>;
  status(): Promise<Answer<Status>>;
  register(): Promise<Answer | null>;
  unregister(project: string): Promise<Answer>;
  /** library: a library name for its own copy; omitted for the copy linked globally. */
  bind(project: string, skill: string, library?: string): Promise<Answer>;
  unbind(project: string, entry: string, choice?: 'global' | 'library'): Promise<Answer>;
  setGlobal(skill: string, enabled: boolean): Promise<Answer>;
  /** library: the folder of the library the skill's registry belongs to. */
  setPolicy(skill: string, auto: boolean, library: string): Promise<Answer>;
  prefer(skill: string, library: string): Promise<Answer>;
  order(names: string[]): Promise<Answer>;
  disconnect(name: string, force: boolean): Promise<Answer>;
  conflicts(library: string): Promise<Answer<ConflictReport>>;
  resolve(library: string, request: ConflictResolution): Promise<Answer>;
  defaultFolder(): Promise<string>;
  chooseFolder(): Promise<string | null>;
  connect(request: ConnectRequest): Promise<{ code: number; messages: string[] }>;
  about(): Promise<About>;
  updateState(): Promise<UpdateState>;
  checkUpdate(): Promise<UpdateState>;
  installUpdate(): Promise<void>;
  onUpdate(listener: (state: UpdateState) => void): () => void;
}
