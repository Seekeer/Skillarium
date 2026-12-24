// Builds the client (Rust) for a development run and the tests; Cargo skips what is up to date.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../client/build.py', import.meta.url));
execFileSync(process.platform === 'win32' ? 'python' : 'python3', [script], { stdio: 'inherit' });
