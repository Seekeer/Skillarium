// Builds client/dist: the whole client as one script, and the Linux lock helper.
// The result depends only on the sources and the locked esbuild version.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });

await build({
  // Names of modules in the comments of the bundle do not depend on the current folder.
  absWorkingDir: root,
  entryPoints: [path.join(root, 'src', 'main.ts')],
  outfile: path.join(dist, 'skillarium.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  charset: 'utf8',
  legalComments: 'none',
});

// flock(2) for Node, which has no such call: a static x86-64 program that locks the
// open file it inherits as descriptor 3. The lock belongs to the open file, so it stays
// with the client after the helper exits. Assembled here byte by byte: no compiler, no
// libc, the same result everywhere. Exit code 0: locked, 1: held by another process.
function lockHelper() {
  const code = Buffer.from([
    0xbf, 0x03, 0x00, 0x00, 0x00, // mov edi, 3             descriptor
    0xbe, 0x06, 0x00, 0x00, 0x00, // mov esi, 6             LOCK_EX | LOCK_NB
    0xb8, 0x49, 0x00, 0x00, 0x00, // mov eax, 73            flock
    0x0f, 0x05, //                   syscall
    0x31, 0xff, //                   xor edi, edi
    0x85, 0xc0, //                   test eax, eax
    0x40, 0x0f, 0x95, 0xc7, //       setne dil
    0xb8, 0x3c, 0x00, 0x00, 0x00, // mov eax, 60            exit
    0x0f, 0x05, //                   syscall
  ]);
  const base = 0x400000n;
  const headers = 64 + 2 * 56;
  const elf = Buffer.alloc(headers);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(elf); // ELF, 64-bit, little-endian
  elf.writeUInt16LE(2, 16); // executable
  elf.writeUInt16LE(62, 18); // x86-64
  elf.writeUInt32LE(1, 20);
  elf.writeBigUInt64LE(base + BigInt(headers), 24); // entry point
  elf.writeBigUInt64LE(64n, 32); // program header offset
  elf.writeUInt16LE(64, 52);
  elf.writeUInt16LE(56, 54);
  elf.writeUInt16LE(2, 56);
  elf.writeUInt32LE(1, 64); // one loadable segment
  elf.writeUInt32LE(5, 68); // read, execute
  elf.writeBigUInt64LE(base, 80);
  elf.writeBigUInt64LE(base, 88);
  elf.writeBigUInt64LE(BigInt(headers + code.length), 96);
  elf.writeBigUInt64LE(BigInt(headers + code.length), 104);
  elf.writeBigUInt64LE(0x1000n, 112);
  elf.writeUInt32LE(0x6474e551, 120); // the stack is not executable
  elf.writeUInt32LE(6, 124);
  return Buffer.concat([elf, code]);
}

const helper = path.join(dist, 'flock');
fs.writeFileSync(helper, lockHelper());
fs.chmodSync(helper, 0o755);
for (const name of ['skillarium.cjs', 'flock']) console.log(`client/dist/${name}  ${fs.statSync(path.join(dist, name)).size} bytes`);
