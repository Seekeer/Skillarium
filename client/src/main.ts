// Entry point of client/dist/skillarium.cjs.
import path from 'node:path';
import { reportFailure, runCommand } from './cli.ts';
import { Failure, Terminal, isFolder } from './system.ts';

// The script as it was called: schedules and links must keep following "current", and Node
// itself resolves that link.
const engine = path.resolve(path.dirname(process.argv[1] ?? ''), '..', '..');
const output = new Terminal();
// An engine installed elsewhere (SKILLARIUM_HOME) stays there when a schedule runs it.
if (path.basename(engine) === 'current' && isFolder(path.join(engine, '..', 'versions'))) {
  process.env.SKILLARIUM_HOME ||= path.dirname(engine);
}

/**
 * PowerShell 5.1 breaks quotes and trailing backslashes of arguments it hands to a
 * program, so its launcher passes them in this variable.
 */
function commandLine(): string[] {
  const passed = process.env.SKILLARIUM_ARGUMENTS;
  delete process.env.SKILLARIUM_ARGUMENTS;
  if (passed === undefined) return process.argv.slice(2);
  const args: unknown = JSON.parse(passed);
  if (!Array.isArray(args)) throw new Failure('Invalid SKILLARIUM_ARGUMENTS.');
  return args.map(String);
}

async function main(): Promise<number> {
  try { return await runCommand(output, engine, commandLine()); } catch (error) { return reportFailure(output, error); }
}

void main().then((code) => { process.exitCode = code; });
