// Questions to a person at the terminal.
import fs from 'node:fs';
import readline from 'node:readline/promises';
import tty from 'node:tty';
import { Failure, windows } from './system.ts';

/** The keyboard, also when standard input is the script itself (curl ... | bash). */
function keyboard(): tty.ReadStream {
  if (process.stdin.isTTY) return process.stdin;
  try { return new tty.ReadStream(fs.openSync(windows ? '\\\\.\\CONIN$' : '/dev/tty', 'r+')); } catch {
    throw new Failure('No terminal to ask for the token; pass --token-file.');
  }
}

/** Reads one line without showing it. */
export async function readSecret(question: string): Promise<string> {
  const input = keyboard();
  // The echo goes off before the question appears: a pasted token must not outrun it.
  input.setRawMode(true);
  process.stderr.write(question);
  try {
    return await new Promise<string>((resolve, reject) => {
      let typed = '';
      input.on('data', (chunk: Buffer) => {
        for (const letter of chunk.toString('utf8')) {
          if (letter === '\r' || letter === '\n' || letter === '\x04') return resolve(typed);
          if (letter === '\x03') return reject(new Failure('Cancelled.', 130));
          if (letter === '\x7f' || letter === '\b') typed = typed.slice(0, -1);
          else if (letter >= ' ') typed += letter;
        }
      });
      input.on('error', reject);
      input.on('end', () => resolve(typed));
      input.resume();
    });
  } finally {
    input.setRawMode(false);
    if (input === process.stdin) input.pause();
    else input.destroy();
    process.stderr.write('\n');
  }
}

/** Null when nobody can answer: standard input is not a terminal or was closed. */
export async function ask(question: string): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const closed = new Promise<null>((resolve) => { terminal.once('close', () => resolve(null)); });
    return await Promise.race([terminal.question(question), closed]);
  } finally { terminal.close(); }
}
