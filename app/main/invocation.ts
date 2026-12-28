// How an agent may start a skill, read from the frontmatter of its SKILL.md.
import fs from 'node:fs';
import path from 'node:path';
import type { Status } from '../shared/api.ts';
import type { StatusReport } from '../shared/client.ts';

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * "manual" — only the user's /name (disable-model-invocation: true),
 * "model" — only the agent itself (user-invocable: false), "auto" — both.
 */
export type Invocation = 'auto' | 'manual' | 'model';

/** Top-level "key: value" lines of the leading --- block, keys and values in lower case. */
function frontmatter(text: string): Record<string, string> {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? '';
  const fields: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const [, key, value = ''] = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line) ?? [];
    if (key) fields[key.toLowerCase()] = value.replace(/^(['"])(.*)\1$/, '$2').toLowerCase();
  }
  return fields;
}

export function invocationOf(text: string): Invocation {
  const fields = frontmatter(text);
  if (fields['disable-model-invocation'] === 'true') return 'manual';
  if (fields['user-invocable'] === 'false') return 'model';
  return 'auto';
}

/** Null when SKILL.md cannot be read. */
export function readInvocation(folder: string): Invocation | null {
  try { return invocationOf(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8')); } catch { return null; }
}

/** Adds "invocation" to every skill of a status, read from its library's folder. */
export function withInvocation(status: StatusReport): Status {
  const folders = new Map(status.libraries.map((library) => [library.name, library.path]));
  return {
    ...status,
    skills: status.skills.map((skill) => {
      const library = folders.get(skill.library);
      const known = library !== undefined && path.isAbsolute(library) && SKILL_NAME.test(skill.name);
      return { ...skill, invocation: known ? readInvocation(path.join(library, 'skills', skill.name)) : null };
    }),
  };
}
