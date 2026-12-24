// Command-line options in the spelling of both native clients.
import { Failure } from './system.ts';

/** "-TokenFile", "--token-file" and "--TokenFile" are one option. */
const optionKey = (name: string): string => name.replace(/^--?/, '').replaceAll('-', '').toLowerCase();

export interface Parsed {
  values: Map<string, string>;
  positional: string[];
}

/** named take a value (--name value, --name=value); switches do not. */
export function parseOptions(args: string[], named: string[], switches: string[] = []): Parsed {
  const values = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const argument = args[i]!;
    const [, written = '', inline] = /^(--?[A-Za-z][A-Za-z-]*)(?:=([\s\S]*))?$/.exec(argument) ?? [];
    const key = optionKey(written);
    if (!written) positional.push(argument);
    else if (named.includes(key)) {
      const value = inline ?? args[i += 1];
      if (value === undefined || value === '') throw new Failure(`${written} needs a value.`, 2);
      values.set(key, value);
    } else if (switches.includes(key) && inline === undefined) values.set(key, 'true');
    else throw new Failure(`Unknown option: ${argument}`, 2);
  }
  return { values, positional };
}

/** Takes --library out of the arguments and leaves the others as they are. */
export function splitLibrary(args: string[]): { library: string; rest: string[] } {
  const rest = [...args];
  const at = rest.findIndex((item) => /^--?library(=|$)/i.test(item));
  if (at < 0) return { library: '', rest };
  const inline = rest[at]!.indexOf('=');
  const [first = '', value = ''] = rest.splice(at, inline < 0 ? 2 : 1);
  const library = inline < 0 ? value : first.slice(inline + 1);
  if (!library) throw new Failure('--library needs a folder or a library name.', 2);
  return { library, rest };
}
