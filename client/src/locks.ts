// The locks shared with the clients before 1.0 and with the server's Python: the same files,
// the same kind of lock (an exclusive open on Windows, flock on Linux).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Failure, sleep, windows } from './system.ts';

// UV_FS_O_EXLOCK: libuv opens the file without sharing, like FileShare.None in .NET.
const EXCLUSIVE = 0x10000000;

export class Lock {
  #descriptor: number | null;

  constructor(descriptor: number) {
    this.#descriptor = descriptor;
  }

  release(): void {
    if (this.#descriptor !== null) fs.closeSync(this.#descriptor);
    this.#descriptor = null;
  }
}

/** The bundle and the helper lie next to each other; the app names the copy it carries. */
let helper = path.join(path.dirname(process.argv[1] ?? ''), 'flock');
export function useLockHelper(file: string): void {
  helper = file;
}

/** Takes the lock, or returns null while another process holds it. */
export function tryLock(file: string): Lock | null {
  const { O_RDWR, O_CREAT } = fs.constants;
  if (windows) {
    try {
      return new Lock(fs.openSync(file, O_RDWR | O_CREAT | EXCLUSIVE));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EBUSY') return null;
      throw error;
    }
  }
  const descriptor = fs.openSync(file, O_RDWR | O_CREAT, 0o666);
  // The helper locks the open file it inherits; the lock stays with this process.
  const result = spawnSync(helper, [], { stdio: ['ignore', 'ignore', 'ignore', descriptor] });
  if (result.status === 0) return new Lock(descriptor);
  fs.closeSync(descriptor);
  if (result.error) throw new Failure(`Cannot lock ${file}: ${result.error.message}`);
  return null;
}

/** Waits for the lock; other runs hold it for seconds. */
export async function waitForLock(file: string, refusal: string): Promise<Lock> {
  const seconds = Number(process.env.AGENT_SKILLS_LOCK_TIMEOUT || 300);
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const lock = tryLock(file);
    if (lock) return lock;
    if (Date.now() > deadline) throw new Failure(refusal);
    await sleep(200);
  }
}
