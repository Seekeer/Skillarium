// Links to skill folders: symlinks on Linux, junctions (no privileges needed) on Windows.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir, samePath, windows, withoutSlash } from './system.ts';

/** Folders of a home or a project where agents look for skills. */
export const AGENT_FOLDERS = ['.agents', '.claude'] as const;

export interface LinkInfo {
  /** Where the link points, absolute; null for anything that is not a link. */
  target: string | null;
}

/** Null when there is nothing at this path. */
export function linkInfo(link: string): LinkInfo | null {
  const stat = fs.lstatSync(link, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isSymbolicLink()) return { target: null };
  return { target: withoutSlash(path.resolve(path.dirname(link), fs.readlinkSync(link).replace(/^\\\\\?\\/, ''))) };
}

function sameFolder(left: string, right: string): boolean {
  if (samePath(left, right)) return true;
  try { return samePath(fs.realpathSync.native(left), fs.realpathSync.native(right)); } catch { return false; }
}

export type LinkState = 'missing' | 'linked' | 'conflict';

export function linkState(link: string, target: string): LinkState {
  const info = linkInfo(link);
  if (!info) return 'missing';
  return info.target !== null && sameFolder(info.target, target) ? 'linked' : 'conflict';
}

export function createLink(link: string, target: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, windows ? 'junction' : 'dir');
}

/** Removes the link itself, never the folder it points to. */
export function removeLink(link: string): void {
  fs.unlinkSync(link);
}

/** Points an existing link elsewhere; the old target returns when that fails. */
export function replaceLink(link: string, target: string, old: string | null): void {
  removeLink(link);
  try {
    createLink(link, target);
  } catch (error) {
    if (old !== null && !linkInfo(link)) createLink(link, old);
    throw error;
  }
}

export const agentLink = (root: string, agent: string, name: string): string => path.join(root, agent, 'skills', name);

/** Global links of a skill, one per agent folder. */
export const globalLinks = (name: string): string[] => AGENT_FOLDERS.map((agent) => agentLink(homeDir(), agent, name));
