// Answers of the client (client/src), as its commands print them: `skillarium projects ...`.

export interface Answer<T = unknown> {
  code: number;
  json: T | null;
  messages: string[];
}

/** An entry of the Skillarium configuration; the name and the URL may be empty. */
export interface ConfiguredLibrary {
  name: string;
  path: string;
  url: string;
}

export type LinkState = 'missing' | 'linked' | 'conflict';

export interface GlobalChoice {
  enabled: boolean;
  manual: boolean;
  /** The project whose binding turns the global links off once it is applied. */
  pending: string | null;
}

export interface FormatStatus {
  library: number;
  supported: number;
  readOnly: boolean;
}

export interface SyncStatus {
  time: string;
  ok: boolean;
  error: string | null;
}

export interface UpdatePolicy {
  source: string;
  policy: 'auto' | 'confirm';
  /** A local switch not yet merged into main. */
  pending: boolean;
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
  /** Of its SKILL.md, in one line; null when it has none. */
  description: string | null;
  /** When it came to the library and changed last; null when the history does not say. */
  added: string | null;
  changed: string | null;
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

/** `projects skill`: SKILL.md with line feeds only. */
export interface SkillText {
  name: string;
  id: string;
  text: string;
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

/** `projects status` */
export interface StatusReport {
  library: string;
  state: string;
  format: FormatStatus | null;
  libraries: LibraryStatus[];
  skills: SkillStatus[];
  projects: ProjectStatus[];
}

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

/** `projects conflicts` */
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

/** What `projects resolve -` reads. */
export interface ConflictResolution {
  upstream: string;
  files: ConflictChoice[];
}
