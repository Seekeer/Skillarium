// Commands of the "Projects" screen and of `skillarium libraries|prefer|disconnect`.
// Exit codes: 3 the last binding needs a global-access choice (JSON answer); 4 the binding
// is saved but not applied (see status); 5 the synchronization conflict changed.
import { Bindings, bindingsLock } from './bindings.ts';
import { explicitLibrary, resolveLibrary } from './config.ts';
import { readResolution, resolveConflicts, showConflicts, type ConflictResolution } from './conflicts.ts';
import { nothingConnected } from './installer.ts';
import { gitPath } from './library.ts';
import { waitForLock, type Lock } from './locks.ts';
import { setUpdatePolicy } from './sync.ts';
import { Failure, type Output } from './system.ts';

/** Number of arguments each command takes: from, to. */
const COMMANDS: Record<string, [number, number]> = {
  status: [0, 0],
  register: [1, 1],
  unregister: [1, 1],
  bind: [2, 3],
  unbind: [2, 3],
  global: [2, 2],
  conflicts: [0, 0],
  resolve: [1, 1],
  policy: [2, 2],
  libraries: [0, 0],
  order: [1, 20],
  prefer: [2, 2],
  disconnect: [1, 2],
};

export const PROJECTS_USAGE = `Usage: skillarium projects [--library <folder|name>] <command> ...
       skillarium projects status
       skillarium projects register <folder> | unregister <folder>
       skillarium projects bind <folder> <skill> [<library>]
       skillarium projects unbind <folder> <skill> [global|library]
       skillarium projects global <skill> on|off
       skillarium projects conflicts | resolve <request.json>
       skillarium projects policy <skill> auto|confirm
       skillarium projects libraries | order <library>... | prefer <skill> <library>|auto
       skillarium projects disconnect <library> [--force]
--library picks the library of policy, conflicts and resolve (a folder or a connected
library's name); links and bindings always cover every connected library.
Exit codes: 3 the last binding needs a global-access choice (JSON on stdout);
            4 the binding is saved but not applied (see status);
            5 the synchronization conflict changed; nothing was merged.`;

/** resolution: the choices for `resolve`, instead of a file with them. */
export async function runProjects(
  output: Output, engine: string, given: string, args: string[], resolution?: ConflictResolution,
): Promise<number> {
  const [command = '', ...rest] = args;
  const range = Object.hasOwn(COMMANDS, command) ? COMMANDS[command]! : null;
  if (!range || rest.length < range[0] || rest.length > range[1]) {
    output.err(PROJECTS_USAGE);
    return 2;
  }
  const [first = '', second = '', third = ''] = rest;
  // After the last library was disconnected, listings show nothing instead of failing.
  const listing = command === 'status' || command === 'libraries';
  const repo = listing && await nothingConnected(given) ? '' : await resolveLibrary(given);
  const locks: Lock[] = [];
  try {
    if (command === 'resolve' || command === 'policy') {
      // The background client uses the same lock; wait for it instead of skipping.
      locks.push(await waitForLock(await gitPath(output, repo, 'agent-skills-sync.lock'), engine,
        'Synchronization is still running; nothing changed. Retry later.'));
    }
    // Links and bindings span all libraries; their own lock comes after the library's.
    if (!listing && command !== 'conflicts') locks.push(await bindingsLock(engine));
    if (command === 'policy') {
      await setUpdatePolicy(output, repo, first, second);
      return 0;
    }
    if (command === 'conflicts') return await showConflicts(output, repo);
    const bindings = await Bindings.load(output, repo, explicitLibrary(given) ? repo : '');
    switch (command) {
      case 'status': return await bindings.status();
      case 'register': return await bindings.register(first);
      case 'unregister': return await bindings.unregister(first);
      case 'bind': return await bindings.bind(first, second, third);
      case 'unbind': return await bindings.unbind(first, second, third);
      case 'global': return await bindings.setGlobal(first, second);
      case 'resolve': return await resolveConflicts(output, repo, resolution ?? readResolution(first), bindings);
      case 'libraries': return await bindings.libraries();
      case 'order': return await bindings.order(rest);
      case 'prefer': return await bindings.prefer(first, second);
      case 'disconnect': return await bindings.disconnect(first, second);
      default: throw new Failure(`Unknown command: ${command}`);
    }
  } finally { for (const lock of locks.reverse()) lock.release(); }
}
