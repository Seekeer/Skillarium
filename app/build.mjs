// Bundles the main process and the preload script; the client (../client/src) goes into the
// first one. The window is built by Vite.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [path.join(root, 'main', 'main.ts'), path.join(root, 'main', 'preload.ts')],
  outdir: path.join(root, 'dist', 'main'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  charset: 'utf8',
  external: ['electron', 'electron-updater'],
});
