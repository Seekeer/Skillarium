// Which libraries the app works with. The client's status already covers all connected
// ones, so the app only needs one library to start from: an explicit choice, or the first
// connected one that is reachable.
import { configuredEntries, isLibrary, readConfig, type ConfiguredLibrary } from '../../client/src/index.ts';
import type { Selection } from '../shared/api.ts';

/** Connected libraries; the app starts even with a configuration it cannot read. */
export function connectedLibraries(): ConfiguredLibrary[] {
  try { return configuredEntries(readConfig()); } catch { return []; }
}

interface Choice {
  /** A folder chosen for this app (environment, settings, development checkout). */
  override?: string;
  libraries?: ConfiguredLibrary[];
  check?: (folder: string) => boolean;
}

export function locate({ override = '', libraries = [], check = isLibrary }: Choice = {}): Pick<Selection, 'override' | 'base' | 'libraries'> {
  if (override) {
    // Like the command, an override without a path separator may name a connected library.
    const named = /[\\/:]/.test(override) ? undefined : libraries.find((item) => item.name === override);
    const folder = named ? named.path : override;
    return { override: folder, base: check(folder) ? folder : null, libraries };
  }
  return { override: '', base: libraries.find((item) => check(item.path))?.path ?? null, libraries };
}
